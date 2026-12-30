//! A host without side effects and with a virtual clock.
#![allow(dead_code)]

use monomacro_core::actions::{Button, LogLevel};
use monomacro_core::control::Control;
use monomacro_core::debugger::Debugger;
use monomacro_core::engine::{Engine, Fault, Host, RunResult, STACK_SIZE};
use monomacro_core::io;
use monomacro_core::keys::Key;
use monomacro_core::model::{Asset, Macro};
use monomacro_core::modules::{Call, Reply};
use monomacro_core::picture::Picture;
use monomacro_core::program::Program;
use serde_json::{json, Value as Json};
use std::sync::Arc;
use std::time::Duration;

type Pixel = Box<dyn FnMut(i32, i32) -> [u8; 3] + Send>;

pub struct VirtualHost {
    pub control: Arc<Control>,
    pub time: Duration,
    pub ops: Vec<String>,
    pub events: Vec<Json>,
    pub cursor: (i32, i32),
    pub random: Vec<f64>,
    pub drawn: usize,
    pub pixel: Pixel,
    /// Stops the run once this many operations were performed.
    pub stop_after: usize,
    /// Fails every operation that starts with this text.
    pub fail_on: Option<&'static str>,
    /// Results of the module steps.
    pub replies: Vec<Reply>,
}

impl Default for VirtualHost {
    fn default() -> Self {
        VirtualHost {
            control: Arc::default(),
            time: Duration::ZERO,
            ops: vec![],
            events: vec![],
            cursor: (0, 0),
            random: vec![0.5],
            drawn: 0,
            pixel: Box::new(|_, _| [0; 3]),
            stop_after: 0,
            fail_on: None,
            replies: vec![],
        }
    }
}

impl VirtualHost {
    fn op(&mut self, op: String) -> Result<(), Fault> {
        if self.fail_on.is_some_and(|f| op.starts_with(f)) {
            return Err("simulated failure".into());
        }
        self.ops.push(op);
        if self.ops.len() == self.stop_after {
            self.control.stop();
        }
        Ok(())
    }

    pub fn logs(&self) -> Vec<&str> {
        self.events.iter().filter(|e| e[0] == "log").filter_map(|e| e[3].as_str()).collect()
    }
}

impl Host for VirtualHost {
    fn now(&self) -> Duration {
        self.time
    }
    fn sleep(&mut self, time: Duration) -> Result<(), Fault> {
        self.time += time;
        if self.control.stopped() { Err(Fault::Stopped) } else { Ok(()) }
    }
    fn local_time(&self, _: Option<f64>) -> Option<chrono::DateTime<chrono::FixedOffset>> {
        Some(chrono::DateTime::parse_from_rfc3339("2026-12-09T15:46:03-08:00").unwrap() + self.time)
    }
    fn random(&mut self) -> f64 {
        self.drawn += 1;
        self.random[(self.drawn - 1) % self.random.len()]
    }
    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), Fault> {
        self.cursor = (x, y);
        self.op(format!("move {x},{y}"))
    }
    fn mouse_button(&mut self, button: Button, down: bool) -> Result<(), Fault> {
        self.op(format!("{} {}", if down { "down" } else { "up" }, button.name()))
    }
    fn wheel(&mut self, delta: i32) -> Result<(), Fault> {
        self.op(format!("wheel {delta}"))
    }
    fn key(&mut self, key: Key, down: bool) -> Result<(), Fault> {
        self.op(format!("key {}{}{}", if down { '+' } else { '-' }, key.vk, if key.extended { "e" } else { "" }))
    }
    fn type_text(&mut self, text: &str, interval: Duration) -> Result<(), Fault> {
        self.op(format!("type {text}"))?;
        self.time += interval * text.chars().count() as u32;
        Ok(())
    }
    fn cursor(&mut self) -> Result<(i32, i32), Fault> {
        Ok(self.cursor)
    }
    fn pixel(&mut self, x: i32, y: i32) -> Result<[u8; 3], Fault> {
        self.op(format!("pixel {x},{y}"))?;
        Ok((self.pixel)(x, y))
    }
    fn open(&mut self, target: &str) -> Result<(), Fault> {
        self.op(format!("open {target}"))
    }
    fn copy_text(&mut self, text: &str) -> Result<(), Fault> {
        self.op(format!("clipboard {text}"))
    }
    fn copy_image(&mut self, asset: &Asset) -> Result<(), Fault> {
        self.op(format!("clipboard image {}", asset.name))
    }
    fn module(&mut self, _: &Arc<str>, call: &Call, images: &[Arc<Picture>]) -> Result<Reply, Fault> {
        let shown: Vec<String> = images.iter().map(|i| format!(" [{} {}]", i.size(), i.rgba[0])).collect();
        self.op(format!("{call:?}{}", shown.concat()))?;
        Ok(if self.replies.is_empty() { Reply::default() } else { self.replies.remove(0) })
    }
    fn node(&mut self, id: &Arc<str>, enter: bool) {
        self.events.push(json!([if enter { "enter" } else { "exit" }, id]));
    }
    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String) {
        self.events.push(json!(["log", level.name(), node, message]));
    }
}

pub fn run_with(mac: &Macro, host: &mut VirtualHost, debugger: Option<&Debugger>) -> RunResult {
    let program = Program::compile(mac);
    let control = host.control.clone();
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .stack_size(STACK_SIZE)
            .spawn_scoped(s, || Engine::new(&program, host, &control, debugger).run())
            .unwrap()
            .join()
            .unwrap()
    })
}

pub fn run(mac: &Macro, host: &mut VirtualHost) -> RunResult {
    run_with(mac, host, None)
}

/// Nested steps as actions and connections: `[type, params]`, `["flow.if", params, then, else]`,
/// `["flow.loop", params, body]`. Step ids are `prefix` and a number in reading order.
pub fn chain(steps: &Json, prefix: &str, actions: &mut Vec<Json>, connections: &mut Vec<Json>) -> Option<String> {
    let mut first = None;
    let mut link: Option<(String, &str)> = None;
    for step in steps.as_array().unwrap() {
        let id = format!("{prefix}{}", actions.len());
        let kind = step[0].as_str().unwrap();
        actions.push(json!({ "id": id, "type": kind, "params": step[1], "order": actions.len() }));
        if let Some((from, port)) = link.take() {
            connections.push(json!({ "from": from, "fromPort": port, "to": id }));
        }
        let ports: &[&str] = match kind {
            "flow.if" => &["true", "false"],
            "flow.loop" => &["body"],
            _ => &[],
        };
        for (i, port) in ports.iter().enumerate() {
            if let Some(to) = step.get(2 + i).and_then(|b| chain(b, prefix, actions, connections)) {
                connections.push(json!({ "from": id, "fromPort": port, "to": to }));
            }
        }
        link = Some((id.clone(), if kind == "flow.loop" { "done" } else { "out" }));
        first.get_or_insert(id);
    }
    first
}

/// Builds a macro from nested steps, see [`chain`]. Step ids are s0, s1, …
pub fn build(steps: Json) -> Macro {
    let (mut actions, mut connections) = (vec![], vec![]);
    chain(&steps, "s", &mut actions, &mut connections);
    let parsed = io::sanitize(&json!({ "id": "m", "name": "Test", "actions": actions, "connections": connections }), None).unwrap();
    assert_eq!(parsed.warnings, Vec::<String>::new());
    parsed.mac
}
