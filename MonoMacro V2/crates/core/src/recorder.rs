//! Converts raw input from the recording hooks into editable steps: mouse
//! moves, clicks, drags, wheel scrolling and key presses.

use crate::actions::Button;
use crate::keys::{normalize_vk, vk_name};
use crate::util::Params;
use serde::Serialize;
use serde_json::{json, Value as Json};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Raw {
    Key { vk: u16, down: bool },
    Move { x: i32, y: i32 },
    Button { button: Button, down: bool, x: i32, y: i32 },
    Wheel { delta: i32 },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RecordedStep {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub params: Params,
}

/// F8 (stop) and F9 (run) control the app and are never recorded.
const RESERVED: [u16; 2] = [0x77, 0x78];
const MOVE_PAUSE: u64 = 140;
const DRAG_THRESHOLD: i32 = 5;
const WHEEL_IDLE: u64 = 280;
const WHEEL_GAP: u64 = 400;
const DOUBLE_CLICK: u64 = 450;

struct Modifier {
    vk: u16,
    name: &'static str,
    down: u64,
    used: bool,
}

struct PendingKey {
    vk: u16,
    combo: String,
    down: u64,
}

struct Path {
    start: u64,
    last: u64,
    x: i32,
    y: i32,
}

struct Held {
    button: Button,
    down: u64,
    x: i32,
    y: i32,
    moved: bool,
}

struct Click {
    button: Button,
    x: i32,
    y: i32,
    count: u32,
    hold: f64,
    interval: u64,
    last: u64,
}

struct Wheel {
    up: bool,
    amount: u32,
    last: u64,
}

/// All times are milliseconds on the same clock.
#[derive(Default)]
pub struct Recorder {
    mods: Vec<Modifier>,
    key: Option<PendingKey>,
    path: Option<Path>,
    held: Vec<Held>,
    click: Option<Click>,
    /// The button that is down now continues `click`.
    extending: bool,
    wheel: Option<Wheel>,
    out: Vec<RecordedStep>,
}

impl Recorder {
    pub fn feed(&mut self, event: Raw, time: u64) -> Vec<RecordedStep> {
        match event {
            Raw::Move { x, y } => self.on_move(x, y, time),
            Raw::Button { button, down: true, x, y } => self.on_button_down(button, x, y, time),
            Raw::Button { button, down: false, x, y } => self.on_button_up(button, x, y, time),
            Raw::Wheel { delta } => self.on_wheel(delta, time),
            Raw::Key { vk, down } => self.on_key(vk, down, time),
        }
        std::mem::take(&mut self.out)
    }

    /// Called regularly, so that gestures end when nothing follows.
    pub fn tick(&mut self, now: u64) -> Vec<RecordedStep> {
        if self.path.as_ref().is_some_and(|p| now.saturating_sub(p.last) > MOVE_PAUSE) {
            self.emit_move();
        }
        if self.click.as_ref().is_some_and(|c| now.saturating_sub(c.last) > DOUBLE_CLICK) {
            self.emit_click();
        }
        if self.wheel.as_ref().is_some_and(|w| now.saturating_sub(w.last) > WHEEL_IDLE) {
            self.emit_wheel();
        }
        std::mem::take(&mut self.out)
    }

    /// Ends the recording. Gestures after `cutoff` are dropped: they are the
    /// click on the app's Stop button.
    pub fn finish(mut self, cutoff: Option<u64>) -> Vec<RecordedStep> {
        let keep = |last: u64| cutoff.is_none_or(|c| last <= c);
        if self.path.as_ref().is_some_and(|p| keep(p.last)) {
            self.emit_move();
        }
        if self.click.as_ref().is_some_and(|c| keep(c.last)) {
            self.emit_click();
        }
        if self.wheel.as_ref().is_some_and(|w| keep(w.last)) {
            self.emit_wheel();
        }
        self.out
    }

    fn push(&mut self, kind: &'static str, params: Json) {
        if let Json::Object(params) = params {
            self.out.push(RecordedStep { kind, params });
        }
    }

    fn push_key(&mut self, combo: &str, hold: u64) {
        self.push("key.press", json!({ "key": combo, "holdMs": hold }));
    }

    fn emit_move(&mut self) {
        if let Some(p) = self.path.take() {
            let time = p.last.saturating_sub(p.start);
            let duration = if time < 16 { 0 } else { time };
            self.push("mouse.move", json!({ "x": p.x, "y": p.y, "duration": duration, "curve": "smooth" }));
        }
    }

    fn emit_click(&mut self) {
        if let Some(c) = self.click.take() {
            self.extending = false;
            let hold = crate::util::js_round(c.hold) as u64;
            self.push(
                "mouse.click",
                json!({ "button": c.button.name(), "count": c.count, "holdMs": hold, "intervalMs": c.interval, "moveFirst": false, "x": c.x, "y": c.y }),
            );
        }
    }

    fn emit_wheel(&mut self) {
        if let Some(w) = self.wheel.take() {
            self.push("mouse.scroll", json!({ "direction": if w.up { "up" } else { "down" }, "amount": w.amount, "intervalMs": 30 }));
        }
    }

    fn on_move(&mut self, x: i32, y: i32, time: u64) {
        if self.path.as_ref().is_some_and(|p| time.saturating_sub(p.last) > MOVE_PAUSE) {
            self.emit_move();
        }
        let path = self.path.get_or_insert(Path { start: time, last: time, x, y });
        (path.last, path.x, path.y) = (time, x, y);
        for b in &mut self.held {
            b.moved |= (x - b.x).abs() > DRAG_THRESHOLD || (y - b.y).abs() > DRAG_THRESHOLD;
        }
    }

    fn on_button_down(&mut self, button: Button, x: i32, y: i32, time: u64) {
        // Finish the movement that brought the cursor here.
        self.emit_move();
        if let Some(c) = &self.click {
            let near = (x - c.x).abs() <= 6 && (y - c.y).abs() <= 6;
            if c.button == button && time.saturating_sub(c.last) <= DOUBLE_CLICK && near {
                self.extending = true;
            } else {
                self.emit_click();
            }
        }
        self.emit_wheel();
        self.held.retain(|h| h.button != button);
        self.held.push(Held { button, down: time, x, y, moved: false });
    }

    fn on_button_up(&mut self, button: Button, x: i32, y: i32, time: u64) {
        let Some(at) = self.held.iter().position(|h| h.button == button) else { return };
        let state = self.held.remove(at);
        let hold = time.saturating_sub(state.down);

        if state.moved {
            // Drag: press, move to the end position, release.
            self.extending = false;
            self.path = None;
            self.push("mouse.down", json!({ "button": button.name() }));
            self.push("mouse.move", json!({ "x": x, "y": y, "duration": hold.max(20), "curve": "smooth" }));
            self.push("mouse.up", json!({ "button": button.name() }));
            return;
        }
        if let (true, Some(c)) = (std::mem::take(&mut self.extending), &mut self.click) {
            c.count += 1;
            if c.count == 2 {
                c.interval = state.down.saturating_sub(c.last);
            }
            c.hold = c.hold * 0.6 + hold as f64 * 0.4;
            c.last = time;
            return;
        }
        self.click = Some(Click { button, x: state.x, y: state.y, count: 1, hold: hold as f64, interval: 80, last: time });
    }

    fn on_wheel(&mut self, delta: i32, time: u64) {
        self.emit_click();
        let up = delta > 0;
        let notches = ((f64::from(delta).abs() / 120.0).round() as u32).max(1);
        if self.wheel.as_ref().is_some_and(|w| w.up != up || time.saturating_sub(w.last) > WHEEL_GAP) {
            self.emit_wheel();
        }
        let wheel = self.wheel.get_or_insert(Wheel { up, amount: 0, last: time });
        wheel.amount += notches;
        wheel.last = time;
    }

    fn on_key(&mut self, vk: u16, down: bool, time: u64) {
        let vk = normalize_vk(vk);
        if RESERVED.contains(&vk) {
            return;
        }
        let Some(name) = vk_name(vk) else { return };
        self.emit_click();
        self.emit_wheel();
        self.emit_move();

        if matches!(vk, 0x10 | 0x11 | 0x12 | 0x5b) {
            let at = self.mods.iter().position(|m| m.vk == vk);
            match (down, at) {
                (true, None) if self.key.is_none() => self.mods.push(Modifier { vk, name, down: time, used: false }),
                (false, Some(at)) => {
                    let m = self.mods.remove(at);
                    if !m.used && self.key.is_none() {
                        self.push_key(m.name, time.saturating_sub(m.down));
                    }
                }
                _ => {}
            }
            return;
        }

        if down {
            if let Some(key) = self.key.take() {
                if key.vk == vk {
                    self.key = Some(key); // auto-repeat
                    return;
                }
                // Rollover: finish the previous key first.
                self.push_key(&key.combo, time.saturating_sub(key.down));
            }
            let mut combo = String::new();
            for modifier in ["Ctrl", "Shift", "Alt", "Win"] {
                if self.mods.iter().any(|m| m.name == modifier) {
                    combo += modifier;
                    combo.push('+');
                }
            }
            self.mods.iter_mut().for_each(|m| m.used = true);
            self.key = Some(PendingKey { vk, combo: combo + name, down: time });
        } else if let Some(key) = self.key.take_if(|k| k.vk == vk) {
            self.push_key(&key.combo, time.saturating_sub(key.down));
        }
    }
}
