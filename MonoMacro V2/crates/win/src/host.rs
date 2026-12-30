//! Connects the macro engine to the real computer, or for dry runs to a
//! simulated mouse and keyboard.

use crate::input::{self, Blocked};
use crate::power::KeepAwake;
use crate::screen::{self, CaptureError, PixelError};
use crate::shell::{self, CopyError};
use crate::time::Sleeper;
use monomacro_core::actions::{Button, LogLevel};
use monomacro_core::control::Control;
use monomacro_core::debugger::Debugger;
use monomacro_core::engine::{Fault, Host, MakeHost};
use monomacro_core::expr::Value;
use monomacro_core::keys::{vk_name, Key};
use monomacro_core::model::Asset;
use monomacro_core::modules::{Area, Call, Look, Pick, Reply, Shade};
use monomacro_core::picture::{check_size, Picture};
use monomacro_core::util::format_ms;
use monomacro_modules::color::{self, Found};
use monomacro_modules::Modules;
use parking_lot::Mutex;
use std::hash::{BuildHasher, Hasher};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// Where progress and log lines go.
pub trait Output: Send + Sized + 'static {
    fn node(&mut self, id: &Arc<str>, enter: bool);
    fn wants_log(&mut self) -> bool;
    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String, elapsed: Duration);
    /// For a task of the same run.
    fn for_task(&self, id: u64, name: &Arc<str>) -> Self;
}

/// Position of the cursor in a dry run.
pub type SimulatedCursor = Arc<Mutex<(i32, i32)>>;

/// How long the engine may compute without waiting before it gives way.
const BUSY_LIMIT: Duration = Duration::from_millis(20);
/// Input events per second that a macro without waits may send, and how many
/// it may send at once. More would fill up the input queue of Windows.
const INPUT_RATE: f64 = 1000.0;
const INPUT_BURST: f64 = 64.0;
const RETRY: Duration = Duration::from_millis(500);
const CLIPBOARD_PATIENCE: Duration = Duration::from_secs(5);
/// Monitors disappear for a moment when they wake up or change resolution.
const MONITOR_PATIENCE: Duration = Duration::from_secs(5);

pub struct WindowsHost<O: Output> {
    control: Arc<Control>,
    debugger: Arc<Debugger>,
    pub output: O,
    /// `None` for live runs.
    dry: Option<SimulatedCursor>,
    modules: Modules,
    started: Instant,
    sleeper: Sleeper,
    last_wait: Instant,
    /// One for all tasks, because Windows has only one queue.
    budget: Arc<Mutex<(f64, Instant)>>,
    random: u64,
    keys: Vec<Key>,
    buttons: Vec<Button>,
    _awake: Option<KeepAwake>,
}

impl<O: Output> WindowsHost<O> {
    /// Has to be created on the thread that runs the macro.
    pub fn new(control: Arc<Control>, debugger: Arc<Debugger>, output: O, modules: Modules, dry: Option<SimulatedCursor>) -> Self {
        let now = Instant::now();
        let awake = dry.is_none().then(KeepAwake::new);
        WindowsHost::with(control, debugger, output, modules, dry, now, Arc::new(Mutex::new((INPUT_BURST, now))), awake)
    }

    #[allow(clippy::too_many_arguments)]
    fn with(
        control: Arc<Control>,
        debugger: Arc<Debugger>,
        output: O,
        modules: Modules,
        dry: Option<SimulatedCursor>,
        started: Instant,
        budget: Arc<Mutex<(f64, Instant)>>,
        awake: Option<KeepAwake>,
    ) -> Self {
        let mut seed = std::hash::RandomState::new().build_hasher();
        seed.write_u32(std::process::id());
        WindowsHost {
            _awake: awake,
            sleeper: Sleeper::new(control.clone()),
            control,
            debugger,
            output,
            dry,
            modules,
            started,
            last_wait: Instant::now(),
            budget,
            random: seed.finish(),
            keys: Vec::new(),
            buttons: Vec::new(),
        }
    }

    fn note(&mut self, level: LogLevel, message: String) {
        let elapsed = self.now();
        self.output.log(level, None, message, elapsed);
    }

    /// Repeats `attempt` while Windows does not let us, until the run is stopped.
    fn insist<T>(&mut self, what: &str, attempt: impl Fn() -> Result<T, Blocked>) -> Result<T, Fault> {
        let mut blocked = false;
        loop {
            match attempt() {
                Ok(value) => {
                    if blocked {
                        self.note(LogLevel::Info, format!("{what} is available again."));
                    }
                    return Ok(value);
                }
                Err(Blocked(code)) => {
                    if !blocked {
                        blocked = true;
                        let message = format!(
                            "{what} is blocked by Windows (error {code}), probably by the lock screen or an administrator prompt. Waiting until it is available."
                        );
                        self.note(LogLevel::Warn, message);
                    }
                    self.sleep(RETRY)?;
                }
            }
        }
    }

    /// Slows down macros that send input without ever waiting.
    fn pace(&mut self) -> Result<(), Fault> {
        if self.control.stopped() {
            return Err(Fault::Stopped);
        }
        let left = {
            let mut budget = self.budget.lock();
            let now = Instant::now();
            let left = (budget.0 + (now - budget.1).as_secs_f64() * INPUT_RATE).min(INPUT_BURST);
            *budget = (left - 1.0, now);
            left
        };
        if left < 1.0 {
            // Wait for several events at once; single ones are too short to wait for.
            self.sleep(Duration::from_secs_f64(8.0 / INPUT_RATE))?;
        }
        Ok(())
    }

    /// Lets go of everything the macro still holds down.
    pub fn release_all(&mut self) {
        if self.keys.is_empty() && self.buttons.is_empty() {
            return;
        }
        let mut names: Vec<String> = self.keys.iter().map(|k| vk_name(k.vk).unwrap_or("?").to_owned()).collect();
        names.extend(self.buttons.iter().map(|b| format!("{} mouse button", b.name())));
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            self.keys.retain(|k| input::key(*k, false).is_err());
            self.buttons.retain(|b| input::button(*b, false).is_err());
            if self.keys.is_empty() && self.buttons.is_empty() {
                let message = format!("Released {}, which the macro was still holding.", names.join(", "));
                return self.note(LogLevel::Info, message);
            }
            if Instant::now() > deadline {
                let message = format!("Could not release {}: input is blocked by Windows.", names.join(", "));
                return self.note(LogLevel::Warn, message);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Left, top, width and height of an area. Waits a moment for missing monitors.
    fn locate(&mut self, area: Area) -> Result<(i32, i32, i32, i32), Fault> {
        let mut missing_since: Option<Instant> = None;
        loop {
            if let Some(place) = screen::locate(area) {
                return Ok(place);
            }
            if missing_since.get_or_insert_with(Instant::now).elapsed() > MONITOR_PATIENCE {
                return Err(match area {
                    Area::Full => "No monitor is connected.".into(),
                    Area::Monitor(number) => format!("Monitor {number} does not exist. {} connected.", screen::monitors().len()),
                    Area::Region { .. } => "The region is outside the screen.".into(),
                }
                .into());
            }
            self.sleep(Duration::from_millis(100))?;
        }
    }

    /// The only place that takes pictures of the screen, when a capture or color step runs.
    fn picture(&mut self, place: (i32, i32, i32, i32)) -> Result<Arc<Picture>, Fault> {
        let picture = self.insist("The screen", || match screen::capture(place) {
            Ok(picture) => Ok(Ok(picture)),
            Err(CaptureError::Blocked(code)) => Err(Blocked(code)),
            Err(CaptureError::Failed(message)) => Ok(Err(message)),
        })??;
        self.last_wait = Instant::now();
        Ok(picture)
    }

    fn capture(&mut self, area: Area) -> Result<Reply, Fault> {
        let place = self.locate(area)?;
        if self.dry.is_some() {
            // Later steps get an empty picture of the same size.
            let (width, height) = (place.2 as u32, place.3 as u32);
            check_size(width, height)?;
            let blank = Picture::new(width, height, vec![0; width as usize * height as usize * 4])?;
            return Ok(Reply::new(format!("Dry run: skipped capturing {}", blank.size())).with("result", Value::Image(Some(blank))));
        }
        let picture = self.picture(place)?;
        Ok(Reply::new(format!("Captured {}", picture.size())).with("result", Value::Image(Some(picture))))
    }

    /// Color steps read the real screen in dry runs too, like pixel conditions.
    /// Only colors and positions leave this function, never the picture.
    fn color(&mut self, shade: Shade, area: Area, look: Look) -> Result<Reply, Fault> {
        let [r, g, b] = shade.rgb;
        let name = format!("#{r:02X}{g:02X}{b:02X}");
        match look {
            Look::Measure => {
                let place = self.locate(area)?;
                let picture = self.picture(place)?;
                let (pixels, all) = (color::measure(&picture, shade), picture.rgba.len() as f64 / 4.0);
                let percent = pixels as f64 / all * 100.0;
                Ok(Reply::new(format!("{name} fills {percent:.1}% ({pixels} pixels)")).with("percent", Value::Num(percent)).with("pixels", Value::Num(pixels as f64)))
            }
            Look::Find { pick, smallest } => {
                let place = self.locate(area)?;
                let picture = self.picture(place)?;
                let near = if pick == Pick::Nearest { self.cursor()? } else { (0, 0) };
                let near = (i64::from(near.0) - i64::from(place.0), i64::from(near.1) - i64::from(place.1));
                let found = color::find(&picture, shade, smallest, pick, near, || self.random());
                let list: Vec<String> = found.spots.iter().map(|s| {
                    let (x, y) = (place.0 + s.x as i32, place.1 + s.y as i32);
                    let (left, top) = (place.0 + s.left as i32, place.1 + s.top as i32);
                    format!(r#"{{"x":{x},"y":{y},"pixels":{},"left":{left},"top":{top},"width":{},"height":{}}}"#, s.pixels, s.width, s.height)
                }).collect();
                let message = match found.spots.first() {
                    None => format!("{name} was not found"),
                    Some(s) => format!("Found {name} in {} spot(s), chose the one at ({}, {}) with {} pixels", found.count, place.0 + s.x as i32, place.1 + s.y as i32, s.pixels),
                };
                Ok(point(Reply::new(message), &found, place)
                    .with("found", Value::Bool(found.count > 0))
                    .with("count", Value::Num(found.count as f64))
                    .with("result", format!("[{}]", list.join(",")).as_str().into()))
            }
            Look::Wait { gone, smallest, every, patience } => {
                let start = self.now();
                loop {
                    let place = self.locate(area)?;
                    let picture = self.picture(place)?;
                    let found = color::find(&picture, shade, smallest, Pick::Largest, (0, 0), || 0.0);
                    drop(picture);
                    let waited = self.now().saturating_sub(start);
                    let after = format_ms(waited.as_millis() as f64);
                    if (found.count == 0) == gone {
                        let message = match found.spots.first() {
                            None => format!("{name} is gone after {after}"),
                            Some(s) => format!("{name} is at ({}, {}) after {after}", place.0 + s.x as i32, place.1 + s.y as i32),
                        };
                        return Ok(point(Reply::new(message), &found, place));
                    }
                    let left = patience.map_or(every, |p| p.saturating_sub(waited));
                    if left.is_zero() {
                        let what = if gone { "disappear" } else { "appear" };
                        let mut reply = point(Reply::default(), &Found::default(), place);
                        reply.failure = Some(format!("{name} did not {what} within {}.", format_ms(patience.unwrap_or_default().as_millis() as f64)));
                        return Ok(reply);
                    }
                    self.sleep(every.min(left))?;
                }
            }
        }
    }

    fn copy(&mut self, attempt: impl Fn() -> Result<(), CopyError>) -> Result<(), Fault> {
        let deadline = Instant::now() + CLIPBOARD_PATIENCE;
        loop {
            match attempt() {
                Ok(()) => return Ok(()),
                Err(CopyError::Failed(message)) => return Err(message.into()),
                Err(CopyError::Busy) if Instant::now() > deadline => {
                    return Err("The clipboard is in use by another program.".into());
                }
                Err(CopyError::Busy) => self.sleep(Duration::from_millis(50))?,
            }
        }
    }
}

/// Adds the position of the best spot, or 0 without one.
fn point(reply: Reply, found: &Found, place: (i32, i32, i32, i32)) -> Reply {
    let (x, y) = found.spots.first().map_or((0, 0), |s| (place.0 + s.x as i32, place.1 + s.y as i32));
    reply.with("pointX", Value::Num(x.into())).with("pointY", Value::Num(y.into()))
}

impl<O: Output> Drop for WindowsHost<O> {
    fn drop(&mut self) {
        self.release_all();
    }
}

impl<O: Output> Host for WindowsHost<O> {
    fn now(&self) -> Duration {
        self.started.elapsed().saturating_sub(self.debugger.paused_time())
    }

    fn sleep(&mut self, time: Duration) -> Result<(), Fault> {
        let finished = self.sleeper.sleep(time);
        self.last_wait = Instant::now();
        if finished { Ok(()) } else { Err(Fault::Stopped) }
    }

    fn breathe(&mut self) {
        if self.last_wait.elapsed() > BUSY_LIMIT {
            let _ = self.sleep(Duration::from_millis(1));
        }
    }

    /// SplitMix64.
    fn random(&mut self) -> f64 {
        self.random = self.random.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.random;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), Fault> {
        if let Some(cursor) = &self.dry {
            *cursor.lock() = (x, y);
            return Ok(());
        }
        self.pace()?;
        self.insist("Mouse input", || input::move_to(x, y))
    }

    fn mouse_button(&mut self, button: Button, down: bool) -> Result<(), Fault> {
        if self.dry.is_some() {
            return Ok(());
        }
        if down {
            self.pace()?;
            self.insist("Mouse input", || input::button(button, true))?;
            if !self.buttons.contains(&button) {
                self.buttons.push(button);
            }
        } else {
            // Also goes through after a stop. If it fails, `release_all` tries again.
            if self.control.stopped() {
                if input::button(button, false).is_err() {
                    return Err(Fault::Stopped);
                }
            } else {
                self.insist("Mouse input", || input::button(button, false))?;
            }
            self.buttons.retain(|b| *b != button);
        }
        Ok(())
    }

    fn wheel(&mut self, delta: i32) -> Result<(), Fault> {
        if self.dry.is_some() {
            return Ok(());
        }
        self.pace()?;
        self.insist("Mouse input", || input::wheel(delta))
    }

    fn key(&mut self, key: Key, down: bool) -> Result<(), Fault> {
        if self.dry.is_some() {
            return Ok(());
        }
        if down {
            self.pace()?;
            self.insist("Keyboard input", || input::key(key, true))?;
            if !self.keys.contains(&key) {
                self.keys.push(key);
            }
        } else {
            if self.control.stopped() {
                if input::key(key, false).is_err() {
                    return Err(Fault::Stopped);
                }
            } else {
                self.insist("Keyboard input", || input::key(key, false))?;
            }
            self.keys.retain(|k| *k != key);
        }
        Ok(())
    }

    fn type_text(&mut self, text: &str, interval: Duration) -> Result<(), Fault> {
        // Dry runs do not wait for simulated typing; the log shows what would be typed.
        if self.dry.is_some() {
            return Ok(());
        }
        let mut chars = text.chars().filter(|c| *c != '\r').peekable();
        while let Some(c) = chars.next() {
            self.pace()?;
            self.insist("Keyboard input", || input::character(c))?;
            if chars.peek().is_some() && !interval.is_zero() {
                self.sleep(interval)?;
            }
        }
        Ok(())
    }

    fn cursor(&mut self) -> Result<(i32, i32), Fault> {
        match &self.dry {
            Some(cursor) => Ok(*cursor.lock()),
            None => self.insist("The cursor", input::cursor),
        }
    }

    fn pixel(&mut self, x: i32, y: i32) -> Result<[u8; 3], Fault> {
        let mut outside_since: Option<Instant> = None;
        loop {
            let result = self.insist("The screen", || match screen::pixel(x, y) {
                Ok(rgb) => Ok(Some(rgb)),
                Err(PixelError::Outside) => Ok(None),
                Err(PixelError::Blocked) => Err(Blocked(5)),
            })?;
            // Reading the screen waits for the next frame, so this was no busy time.
            self.last_wait = Instant::now();
            if let Some(rgb) = result {
                return Ok(rgb);
            }
            if outside_since.get_or_insert_with(Instant::now).elapsed() > MONITOR_PATIENCE {
                return Err(format!("Pixel ({x}, {y}) is outside the screen.").into());
            }
            self.sleep(Duration::from_millis(100))?;
        }
    }

    fn open(&mut self, target: &str) -> Result<(), Fault> {
        if self.dry.is_some() {
            self.note(LogLevel::Info, format!("Dry run: skipped opening \"{target}\""));
            return Ok(());
        }
        let (done, result) = mpsc::channel();
        let name = target.to_owned();
        std::thread::Builder::new()
            .name("open".into())
            .spawn(move || done.send(shell::open(&name)))
            .map_err(|e| e.to_string())?;
        loop {
            match result.try_recv() {
                Ok(result) => return result.map_err(Fault::from),
                Err(mpsc::TryRecvError::Empty) => self.sleep(Duration::from_millis(10))?,
                Err(mpsc::TryRecvError::Disconnected) => return Err(format!("Could not open \"{target}\".").into()),
            }
        }
    }

    fn copy_text(&mut self, text: &str) -> Result<(), Fault> {
        if self.dry.is_some() {
            let length = text.encode_utf16().count();
            self.note(LogLevel::Info, format!("Dry run: skipped copying {length} character(s) to the clipboard"));
            return Ok(());
        }
        self.copy(|| shell::copy_text(text))
    }

    fn copy_image(&mut self, asset: &Asset) -> Result<(), Fault> {
        if self.dry.is_some() {
            self.note(LogLevel::Info, format!("Dry run: skipped copying the image \"{}\" to the clipboard", asset.name));
            return Ok(());
        }
        let image = shell::decode_image(asset)?;
        self.copy(|| shell::copy_image(&image))
    }

    fn module(&mut self, step: &Arc<str>, call: &Call, images: &[Arc<Picture>]) -> Result<Reply, Fault> {
        match call {
            Call::Capture { area } => return self.capture(*area),
            Call::Color { shade, area, look } => return self.color(*shade, *area, *look),
            Call::PixelColor { at } => {
                let (x, y) = at.map_or_else(|| self.cursor(), Ok)?;
                let [r, g, b] = self.pixel(x, y)?;
                let color = format!("#{r:02x}{g:02x}{b:02x}");
                return Ok(Reply::new(format!("The color at ({x}, {y}) is {}", color.to_uppercase())).with("result", color.as_str().into()));
            }
            _ => {}
        }
        let (output, debugger, started) = (&mut self.output, &self.debugger, self.started);
        self.modules.run(call, images, &mut |level, message| output.log(level, Some(step), message, started.elapsed().saturating_sub(debugger.paused_time())))
    }

    fn node(&mut self, id: &Arc<str>, enter: bool) {
        self.output.node(id, enter);
    }

    fn wants_log(&mut self) -> bool {
        self.output.wants_log()
    }

    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String) {
        let elapsed = self.now();
        self.output.log(level, node, message, elapsed);
    }

    fn for_task(&self, id: u64, name: &Arc<str>, control: &Arc<Control>) -> Option<MakeHost<Self>> {
        let (control, debugger, output, modules) = (control.clone(), self.debugger.clone(), self.output.for_task(id, name), self.modules.for_task(control));
        let (dry, started, budget) = (self.dry.clone(), self.started, self.budget.clone());
        // The thread of the main script keeps the computer awake until all tasks are done.
        Some(Box::new(move || WindowsHost::with(control, debugger, output, modules, dry, started, budget, None)))
    }
}
