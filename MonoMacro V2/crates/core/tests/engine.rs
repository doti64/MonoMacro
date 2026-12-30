mod common;

use common::{build, run, run_with, VirtualHost};
use monomacro_core::control::Control;
use monomacro_core::debugger::{Debugger, PauseInfo, PauseReason, Resume};
use monomacro_core::io;
use monomacro_core::model::{Macro, RunStatus};
use serde_json::{json, Value as Json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::Duration;

#[test]
fn stopping_releases_what_a_step_holds() {
    let mac = build(json!([["key.press", { "key": "Ctrl+C", "holdMs": 500 }], ["flow.wait", {}]]));
    let mut host = VirtualHost { stop_after: 2, ..Default::default() };
    assert_eq!(run(&mac, &mut host).status, RunStatus::Stopped);
    assert_eq!(host.ops, ["key +17", "key +67", "key -67", "key -17"]);

    let mac = build(json!([["mouse.drag", { "x2": 500, "duration": 300 }]]));
    let mut host = VirtualHost { stop_after: 5, ..Default::default() };
    assert_eq!(run(&mac, &mut host).status, RunStatus::Stopped);
    assert_eq!(host.ops.last().unwrap(), "up left");
}

#[test]
fn a_failed_key_releases_the_others() {
    let mac = build(json!([["key.press", { "key": "Ctrl+C" }]]));
    let mut host = VirtualHost { fail_on: Some("key +67"), ..Default::default() };
    let result = run(&mac, &mut host);
    assert_eq!(result.error.as_deref(), Some("Press key: simulated failure"));
    assert_eq!(host.ops, ["key +17", "key -17"]);
}

#[test]
fn while_loops_can_run_without_a_limit() {
    let condition = json!({ "type": "chance", "chance": 50 });
    let mac = build(json!([["flow.loop", { "mode": "while", "condition": condition, "maxIterations": 0 }, [["flow.comment", {}]]]]));
    let mut random = vec![0.0; 150_000];
    random.push(0.9);
    let mut host = VirtualHost { random, ..Default::default() };
    let result = run(&mac, &mut host);
    assert_eq!((result.status, result.steps), (RunStatus::Success, 150_001));
}

#[test]
fn deep_nesting_is_an_error_not_a_crash() {
    let nest = |levels: usize| {
        let mut actions = vec![];
        let mut connections = vec![];
        for i in 0..levels {
            actions.push(json!({ "id": format!("s{i}"), "type": "flow.loop", "params": { "count": 1 } }));
            if i > 0 {
                connections.push(json!({ "from": format!("s{}", i - 1), "fromPort": "body", "to": format!("s{i}") }));
            }
        }
        io::sanitize(&json!({ "actions": actions, "connections": connections }), None).unwrap().mac
    };
    assert_eq!(run(&nest(250), &mut VirtualHost::default()).status, RunStatus::Success);
    let result = run(&nest(50_000), &mut VirtualHost::default());
    assert!(result.error.unwrap().contains("nested too deeply"));
}

/// Weeks of simulated time; counters and clocks must stay exact.
#[test]
fn a_month_of_ticks() {
    let mac = build(json!([["flow.loop", { "mode": "infinite" }, [["key.press", { "key": "Space", "holdMs": 60 }], ["flow.wait", { "ms": 2000 }]]]]));
    let iterations = 30 * 24 * 3600 * 1000 / 2060;
    let mut host = Weeks { inner: VirtualHost::default(), presses: 0, limit: iterations };
    let program = monomacro_core::program::Program::compile(&mac);
    let control = host.inner.control.clone();
    let result = monomacro_core::engine::Engine::new(&program, &mut host, &control, None).run();
    assert_eq!(result.status, RunStatus::Stopped);
    assert_eq!(result.duration_ms, (iterations - 1) as f64 * 2060.0);
    assert_eq!(host.presses, iterations);
}

/// Counts instead of recording.
struct Weeks {
    inner: VirtualHost,
    presses: u64,
    limit: u64,
}

impl monomacro_core::engine::Host for Weeks {
    fn now(&self) -> Duration {
        self.inner.time
    }
    fn sleep(&mut self, time: Duration) -> Result<(), monomacro_core::engine::Fault> {
        if self.presses == self.limit {
            self.inner.control.stop();
            return Err(monomacro_core::engine::Fault::Stopped);
        }
        self.inner.time += time;
        Ok(())
    }
    fn random(&mut self) -> f64 {
        0.5
    }
    fn key(&mut self, _: monomacro_core::keys::Key, down: bool) -> Result<(), monomacro_core::engine::Fault> {
        self.presses += u64::from(down);
        Ok(())
    }
    fn mouse_move(&mut self, _: i32, _: i32) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn mouse_button(&mut self, _: monomacro_core::actions::Button, _: bool) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn wheel(&mut self, _: i32) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn type_text(&mut self, _: &str, _: Duration) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn cursor(&mut self) -> Result<(i32, i32), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn pixel(&mut self, _: i32, _: i32) -> Result<[u8; 3], monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn open(&mut self, _: &str) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn copy_text(&mut self, _: &str) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn copy_image(&mut self, _: &monomacro_core::model::Asset) -> Result<(), monomacro_core::engine::Fault> {
        unreachable!()
    }
    fn node(&mut self, _: &Arc<str>, _: bool) {}
    fn wants_log(&mut self) -> bool {
        false
    }
    fn log(&mut self, _: monomacro_core::actions::LogLevel, _: Option<&Arc<str>>, _: String) {}
}

/* ---- Debugger ---- */

struct Session {
    debugger: Arc<Debugger>,
    control: Arc<Control>,
    pauses: Receiver<PauseInfo>,
    resumed: Arc<AtomicUsize>,
    thread: std::thread::JoinHandle<(RunStatus, VirtualHost)>,
}

impl Session {
    fn start(mac: Macro, breakpoints: &[&str], pause_at_start: bool) -> Session {
        let control = Arc::new(Control::default());
        let (tx, pauses) = channel();
        let tx = parking_lot::Mutex::new(tx);
        let resumed = Arc::new(AtomicUsize::new(0));
        let count = resumed.clone();
        let debugger = Arc::new(Debugger::new(
            control.clone(),
            breakpoints.iter().map(|s| s.to_string()).collect(),
            pause_at_start,
            Box::new(move |info| tx.lock().send(info.clone()).unwrap()),
            Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
            }),
        ));
        let (d, c) = (debugger.clone(), control.clone());
        let thread = std::thread::spawn(move || {
            let mut host = VirtualHost { control: c, ..Default::default() };
            (run_with(&mac, &mut host, Some(&d)).status, host)
        });
        Session { debugger, control, pauses, resumed, thread }
    }

    fn pause(&self) -> PauseInfo {
        self.pauses.recv_timeout(Duration::from_secs(10)).expect("the run did not pause")
    }

    fn go(&self, command: Resume) -> PauseInfo {
        assert!(self.debugger.resume(command));
        self.pause()
    }

    fn finish(self) -> (RunStatus, VirtualHost) {
        self.thread.join().unwrap()
    }
}

/// s0 log, s1 loop (s2 log, s3 log), s4 log
fn looping() -> Macro {
    let log = |m: &str| json!(["flow.log", { "message": m }]);
    build(json!([log("start"), ["flow.loop", { "count": 2 }, [log("a"), log("b")]], log("end")]))
}

fn at(info: &PauseInfo) -> (&str, PauseReason) {
    (&info.node_id, info.reason)
}

#[test]
fn stepping_through_a_loop() {
    let s = Session::start(looping(), &[], true);
    assert_eq!(at(&s.pause()), ("s0", PauseReason::Start));
    assert_eq!(at(&s.go(Resume::Step)), ("s1", PauseReason::Step));
    let inside = s.go(Resume::Step);
    assert_eq!((at(&inside), inside.depth, inside.step), (("s2", PauseReason::Step), 1, 3));
    assert_eq!((inside.loops[0].iteration, inside.loops[0].total), (1, Some(2)));
    let next = s.go(Resume::RunTo { node_id: "s2".into() });
    assert_eq!((at(&next), next.loops[0].iteration), (("s2", PauseReason::RunTo), 2));
    assert!(s.debugger.is_paused());
    assert!(s.debugger.resume(Resume::Continue));
    let resumed = s.resumed.clone();
    let (status, host) = s.finish();
    assert_eq!((status, resumed.load(Ordering::SeqCst)), (RunStatus::Success, 4));
    assert_eq!(host.logs().last(), Some(&"end"));
}

#[test]
fn stepping_over_a_loop_and_breakpoints() {
    let s = Session::start(looping(), &["s1", "s3"], false);
    assert_eq!(at(&s.pause()), ("s1", PauseReason::Breakpoint));
    assert_eq!(at(&s.go(Resume::StepOver)), ("s3", PauseReason::Breakpoint));
    s.debugger.set_breakpoints(vec!["s1".into()]);
    assert_eq!(at(&s.go(Resume::StepOver)), ("s2", PauseReason::Step));
    assert_eq!(at(&s.go(Resume::StepOver)), ("s3", PauseReason::Step));
    assert_eq!(at(&s.go(Resume::StepOver)), ("s4", PauseReason::Step));
    s.debugger.resume(Resume::Continue);
    assert_eq!(s.finish().0, RunStatus::Success);
}

#[test]
fn stopping_a_paused_run() {
    let s = Session::start(looping(), &["s4"], false);
    s.pause();
    s.control.stop();
    let resumed = s.resumed.clone();
    let (status, host) = s.finish();
    assert_eq!((status, resumed.load(Ordering::SeqCst)), (RunStatus::Stopped, 0));
    assert!(!host.logs().contains(&"end"));
}

#[test]
fn paused_variables_and_calls() {
    let mac: Json = json!({
        "actions": [{ "id": "call", "type": "script.call", "params": { "target": "s", "args": { "i": "total + 1" } } }],
        "connections": [],
        "entry": { "id": "main", "name": "Main" },
        "scripts": [{ "id": "s", "name": "Child", "inputs": [{ "id": "i", "name": "n", "type": "number", "value": 0 }],
            "actions": [{ "id": "inner", "type": "flow.comment" }] }],
        "variables": [{ "id": "v", "name": "total", "type": "number", "value": 4 }],
    });
    let s = Session::start(io::sanitize(&mac, None).unwrap().mac, &["inner"], false);
    let info = s.pause();
    assert_eq!(json!(info.calls), json!(["main", "s"]));
    assert_eq!(
        json!(info.variables),
        json!([{ "name": "n", "value": 5, "shared": false }, { "name": "total", "value": 4, "shared": true }])
    );
    s.debugger.resume(Resume::Continue);
    assert_eq!(s.finish().0, RunStatus::Success);
}
