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
use monomacro_core::engine::{Fault, Host};
use monomacro_core::expr::Value;
use monomacro_core::keys::{vk_name, Key};
use monomacro_core::model::Asset;
use monomacro_core::modules::{Area, Call, Reply};
use monomacro_core::picture::{check_size, Picture};
use monomacro_modules::Modules;
use parking_lot::Mutex;
use std::hash::{BuildHasher, Hasher};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// Where progress and log lines go.
pub trait Output {
    fn node(&mut self, id: &Arc<str>, enter: bool);
    fn wants_log(&mut self) -> bool;
    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String, elapsed: Duration);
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
    budget: (f64, Instant),
    random: u64,
    keys: Vec<Key>,
    buttons: Vec<Button>,
    _awake: Option<KeepAwake>,
}

impl<O: Output> WindowsHost<O> {
    /// Has to be created on the thread that runs the macro.
    pub fn new(control: Arc<Control>, debugger: Arc<Debugger>, output: O, modules: Modules, dry: Option<SimulatedCursor>) -> Self {
        let now = Instant::now();
        let mut seed = std::hash::RandomState::new().build_hasher();
        seed.write_u32(std::process::id());
        WindowsHost {
            _awake: dry.is_none().then(KeepAwake::new),
            sleeper: Sleeper::new(control.clone()),
            control,
            debugger,
            output,
            dry,
            modules,
            started: now,
            last_wait: now,
            budget: (INPUT_BURST, now),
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
        let now = Instant::now();
        let (left, at) = self.budget;
        let left = (left + (now - at).as_secs_f64() * INPUT_RATE).min(INPUT_BURST);
        self.budget = (left - 1.0, now);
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

    /// The only place that takes pictures of the screen, when a capture step runs.
    fn capture(&mut self, area: Area) -> Result<Reply, Fault> {
        let mut missing_since: Option<Instant> = None;
        let place = loop {
            if let Some(place) = screen::locate(area) {
                break place;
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
        };
        if self.dry.is_some() {
            // Later steps get an empty picture of the same size.
            let (width, height) = (place.2 as u32, place.3 as u32);
            check_size(width, height)?;
            let blank = Picture::new(width, height, vec![0; width as usize * height as usize * 4])?;
            return Ok(Reply::new(format!("Dry run: skipped capturing {}", blank.size())).with("result", Value::Image(Some(blank))));
        }
        let picture = self.insist("The screen", || match screen::capture(place) {
            Ok(picture) => Ok(Ok(picture)),
            Err(CaptureError::Blocked(code)) => Err(Blocked(code)),
            Err(CaptureError::Failed(message)) => Ok(Err(message)),
        })??;
        self.last_wait = Instant::now();
        Ok(Reply::new(format!("Captured {}", picture.size())).with("result", Value::Image(Some(picture))))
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
        if let Call::Capture { area } = call {
            return self.capture(*area);
        }
        let (output, started) = (&mut self.output, self.started);
        self.modules.run(call, images, &mut |level, message| output.log(level, Some(step), message, started.elapsed()))
    }

    fn node(&mut self, id: &Arc<str>, enter: bool) {
        self.output.node(id, enter);
    }

    fn wants_log(&mut self) -> bool {
        self.output.wants_log()
    }

    fn log(&mut self, level: LogLevel, node: &Arc<str>, message: String) {
        let elapsed = self.now();
        self.output.log(level, Some(node), message, elapsed);
    }
}
