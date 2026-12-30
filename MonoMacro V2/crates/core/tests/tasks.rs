//! Tasks that run at the same time, in real time but with short waits.

mod common;

use common::chain;
use monomacro_core::actions::{Button, LogLevel};
use monomacro_core::control::Control;
use monomacro_core::debugger::{Debugger, PauseInfo, PauseReason, Resume};
use monomacro_core::engine::{Engine, Fault, Host, MakeHost, RunResult, STACK_SIZE};
use monomacro_core::keys::Key;
use monomacro_core::model::{Asset, Macro, RunStatus};
use monomacro_core::program::Program;
use monomacro_core::tasks::{TaskInfo, Tasks};
use monomacro_core::{io, validate};
use parking_lot::Mutex;
use serde_json::{json, Value as Json};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant};

type Lines = Arc<Mutex<Vec<String>>>;

/// Writes down what happens as "task: what". Input takes a moment.
struct Real {
    name: String,
    control: Arc<Control>,
    lines: Lines,
    started: Instant,
}

impl Real {
    fn put(&self, what: String) -> Result<(), Fault> {
        self.lines.lock().push(format!("{}: {what}", self.name));
        Ok(())
    }
}

impl Drop for Real {
    fn drop(&mut self) {
        let _ = self.put("gone".into());
    }
}

impl Host for Real {
    fn now(&self) -> Duration {
        self.started.elapsed()
    }
    fn sleep(&mut self, time: Duration) -> Result<(), Fault> {
        if self.control.wait_for(time) { Ok(()) } else { Err(Fault::Stopped) }
    }
    fn random(&mut self) -> f64 {
        0.5
    }
    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), Fault> {
        self.put(format!("move {x},{y}"))
    }
    fn mouse_button(&mut self, _: Button, down: bool) -> Result<(), Fault> {
        self.put(if down { "down" } else { "up" }.into())
    }
    fn wheel(&mut self, delta: i32) -> Result<(), Fault> {
        self.put(format!("wheel {delta}"))
    }
    fn key(&mut self, key: Key, down: bool) -> Result<(), Fault> {
        self.put(format!("key {}{}", if down { '+' } else { '-' }, key.vk as u8 as char))
    }
    fn type_text(&mut self, text: &str, _: Duration) -> Result<(), Fault> {
        self.put(format!("type {text}"))
    }
    fn cursor(&mut self) -> Result<(i32, i32), Fault> {
        Ok((0, 0))
    }
    fn pixel(&mut self, _: i32, _: i32) -> Result<[u8; 3], Fault> {
        panic!("a bug")
    }
    fn open(&mut self, _: &str) -> Result<(), Fault> {
        Err("simulated failure".into())
    }
    fn copy_text(&mut self, _: &str) -> Result<(), Fault> {
        Ok(())
    }
    fn copy_image(&mut self, _: &Asset) -> Result<(), Fault> {
        Ok(())
    }
    fn node(&mut self, _: &Arc<str>, _: bool) {}
    fn log(&mut self, _: LogLevel, _: Option<&Arc<str>>, message: String) {
        let _ = self.put(message);
    }
    fn for_task(&self, _: u64, name: &Arc<str>, control: &Arc<Control>) -> Option<MakeHost<Self>> {
        let (name, control, lines, started) = (name.to_string(), control.clone(), self.lines.clone(), self.started);
        Some(Box::new(move || Real { name, control, lines, started }))
    }
}

/// A macro with the custom operations `(name, steps)` and shared number variables.
fn project(steps: Json, operations: &[(&str, Json)], variables: &[&str]) -> Macro {
    let body = |id: &str, steps: &Json| {
        let (mut actions, mut connections) = (vec![], vec![]);
        chain(steps, id, &mut actions, &mut connections);
        json!({ "id": id, "name": id, "actions": actions, "connections": connections })
    };
    let mut raw = body("main", &steps);
    raw["entry"] = json!({ "id": "entry", "name": "Main" });
    raw["operations"] = operations.iter().map(|(name, steps)| body(name, steps)).collect();
    raw["variables"] = variables.iter().map(|v| json!({ "id": v, "name": v, "type": "number", "value": 0 })).collect();
    io::sanitize(&raw, None).unwrap().mac
}

/// A step that starts a task.
fn task(target: &str, extra: Json) -> Json {
    let mut params = json!({ "target": target, "task": true });
    params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    json!(["custom.run", params])
}

fn log(message: &str) -> Json {
    json!(["flow.log", { "message": message }])
}

fn wait(ms: u32) -> Json {
    json!(["flow.wait", { "ms": ms }])
}

fn set(name: &str, value: &str) -> Json {
    json!(["var.set", { "name": name, "value": value }])
}

fn forever(steps: Json) -> Json {
    json!(["flow.loop", { "mode": "infinite" }, steps])
}

struct Session {
    control: Arc<Control>,
    tasks: Arc<Tasks>,
    debugger: Arc<Debugger>,
    lines: Lines,
    lists: Arc<Mutex<Vec<Vec<TaskInfo>>>>,
    pauses: Receiver<PauseInfo>,
    result: Receiver<RunResult>,
}

impl Session {
    fn start(mac: Macro, breakpoints: &[&str]) -> Session {
        let control = Arc::new(Control::default());
        let (lines, lists) = (Lines::default(), Arc::new(Mutex::new(Vec::new())));
        let (tx, pauses) = channel();
        let tx = Mutex::new(tx);
        let on_pause = Box::new(move |info: &PauseInfo| tx.lock().send(info.clone()).unwrap());
        let debugger = Arc::new(Debugger::new(control.clone(), breakpoints.iter().map(|s| s.to_string()).collect(), false, on_pause, Box::new(|| {})));
        let l = lists.clone();
        let tasks = Tasks::new(&control, Some(Box::new(move |list| l.lock().push(list))));
        let (done, result) = channel();
        let (c, t, d, out) = (control.clone(), tasks.clone(), debugger.clone(), lines.clone());
        let work = move || {
            let program = Program::compile(&mac);
            let mut host = Real { name: "main".into(), control: c.clone(), lines: out, started: Instant::now() };
            let result = Engine::new(&program, &mut host, &c, Some(&d)).with_tasks(t).run();
            drop(host);
            let _ = done.send(result);
        };
        std::thread::Builder::new().stack_size(STACK_SIZE).spawn(work).unwrap();
        Session { control, tasks, debugger, lines, lists, pauses, result }
    }

    fn end(&self) -> RunResult {
        self.result.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| panic!("the run did not end: {:#?}", self.lines.lock()))
    }

    fn pause(&self) -> PauseInfo {
        self.pauses.recv_timeout(Duration::from_secs(10)).expect("the run did not pause")
    }

    fn until(&self, line: &str) {
        let end = Instant::now() + Duration::from_secs(10);
        while !self.lines.lock().iter().any(|l| l == line) {
            assert!(Instant::now() < end, "no \"{line}\": {:#?}", self.lines.lock());
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

fn run(mac: Macro) -> (RunResult, Vec<String>) {
    let session = Session::start(mac, &[]);
    let result = session.end();
    let lines = session.lines.lock().clone();
    assert_eq!(session.tasks.count(), 0);
    if let Some(last) = session.lists.lock().last() {
        assert!(last.is_empty(), "the list of tasks is empty in the end");
    }
    (result, lines)
}

fn position(lines: &[String], line: &str) -> usize {
    lines.iter().position(|l| l == line).unwrap_or_else(|| panic!("no \"{line}\": {lines:#?}"))
}

fn ok(result: &RunResult) {
    assert_eq!((result.status, &result.error), (RunStatus::Success, &None));
}

#[test]
fn tasks_run_beside_the_main_script() {
    let mac = project(json!([task("Watch", json!({})), log("next"), wait(60), log("end")]), &[("Watch", json!([wait(20), log("seen"), wait(80), log("late")]))], &[]);
    let (result, lines) = run(mac);
    ok(&result);
    assert_eq!(result.steps, 8);
    let order: Vec<usize> = ["main: next", "Watch: seen", "main: end", "main: The main script is done. Waiting for \"Watch\".", "Watch: late", "Watch: gone", "main: gone"].iter().map(|l| position(&lines, l)).collect();
    assert!(order.is_sorted(), "{lines:#?}");
}

#[test]
fn a_task_can_end_with_the_main_script() {
    let watch = json!([forever(json!([wait(5)]))]);
    let (result, lines) = run(project(json!([task("Watch", json!({ "taskEnd": "stop" })), wait(20)]), &[("Watch", watch)], &[]));
    ok(&result);
    position(&lines, "Watch: The task \"Watch\" was stopped.");
}

#[test]
fn starting_it_again() {
    let op = || ("Op", json!([log("begin"), wait(50), log("finish")]));
    let count = |lines: &[String], end: &str| lines.iter().filter(|l| l.ends_with(end)).count();
    let twice = |again: &str| run(project(json!([task("Op", json!({ "taskAgain": again })), wait(15), task("Op", json!({ "taskAgain": again }))]), &[op()], &[]));

    let (result, lines) = twice("leave");
    ok(&result);
    assert_eq!((count(&lines, ": begin"), count(&lines, ": finish")), (1, 1));
    position(&lines, "main: The task \"Op\" is already running.");

    let (result, lines) = twice("restart");
    ok(&result);
    assert_eq!((count(&lines, ": begin"), count(&lines, ": finish")), (2, 1));
    let second = lines.iter().rposition(|l| l.ends_with(": begin")).unwrap();
    assert!(position(&lines, "Op: gone") < second, "the first one lets go before the second one begins: {lines:#?}");

    let (result, lines) = twice("another");
    ok(&result);
    assert_eq!(count(&lines, ": finish"), 2);
    position(&lines, "Op #2: finish");
}

#[test]
fn a_task_can_restart_itself() {
    let op = json!([set("n", "n + 1"), ["flow.if", { "condition": { "type": "expr", "expression": "n < 5" } }, [task("Op", json!({ "taskAgain": "restart" })), wait(5000)]], log("last")]);
    let (result, lines) = run(project(json!([task("Op", json!({}))]), &[("Op", op)], &["n"]));
    ok(&result);
    assert_eq!(lines.iter().filter(|l| l.ends_with(": last")).count(), 1);
    assert_eq!(lines.iter().filter(|l| l.contains("was stopped")).count(), 4);
}

#[test]
fn shared_variables_count_right() {
    let add = json!([["flow.loop", { "count": 2000 }, [set("n", "n + 1")]]]);
    let start = |i: u32| task("Add", json!({ "taskName": format!("Add {i}") }));
    let main = json!([start(1), start(2), start(3), start(4), ["task.wait", { "task": "" }], ["flow.log", { "message": "${n}" }]]);
    let (result, lines) = run(project(main, &[("Add", add)], &["n"]));
    ok(&result);
    position(&lines, "main: 8000");
}

#[test]
fn inputs_locals_and_results() {
    let mut mac = project(
        json!([
            ["custom.run", { "target": "Op", "task": true, "taskAgain": "another", "args": { "i": "20" }, "results": { "o": "a" } }],
            ["custom.run", { "target": "Op", "task": true, "taskAgain": "another", "args": { "i": "30" }, "results": { "o": "b" } }],
            ["task.wait", { "task": "op" }],
            ["flow.log", { "message": "${a} ${b}" }]
        ]),
        &[("Op", json!([wait(10), set("out", "in_ * 2")]))],
        &["a", "b"],
    );
    let def = |id: &str, name: &str| serde_json::from_value(json!({ "id": id, "name": name, "type": "number", "value": 0 })).unwrap();
    mac.operations[0].info.inputs = vec![def("i", "in_")];
    mac.operations[0].info.outputs = vec![def("o", "out")];
    let (result, lines) = run(mac);
    ok(&result);
    position(&lines, "main: 40 60");
}

#[test]
fn failures() {
    let op = || ("Op", json!([["system.open", { "target": "x" }]]));
    let main = |extra: Json| json!([task("Op", extra), wait(50), log("on")]);
    let (result, lines) = run(project(main(json!({})), &[op()], &[]));
    assert_eq!((result.status, result.error.as_deref(), result.failed_node_id.as_deref()), (RunStatus::Error, Some("Task \"Op\": Open file or URL: simulated failure"), Some("Op0")));
    assert!(!lines.contains(&"main: on".into()));

    let (result, lines) = run(project(main(json!({ "taskError": "continue" })), &[op()], &[]));
    ok(&result);
    position(&lines, "Op: The task \"Op\" failed: Open file or URL: simulated failure The macro goes on.");
    position(&lines, "main: on");

    // A crash in a task ends the run like an error.
    let crash = json!([["flow.if", { "condition": { "type": "pixel", "x": 1, "y": 1 } }]]);
    let (result, _) = run(project(main(json!({})), &[("Op", crash)], &[]));
    assert_eq!((result.status, result.error.as_deref()), (RunStatus::Error, Some("Task \"Op\": Internal error: a bug")));

    // So does a failure in the main script for the tasks.
    let (result, lines) = run(project(json!([task("Op", json!({})), wait(20), ["system.open", { "target": "x" }]]), &[("Op", json!([wait(5000)]))], &[]));
    assert_eq!((result.status, result.error.as_deref()), (RunStatus::Error, Some("Open file or URL: simulated failure")));
    position(&lines, "Op: The task \"Op\" was stopped.");
}

#[test]
fn a_task_can_end_the_macro() {
    let (result, lines) = run(project(json!([task("Op", json!({})), wait(5000)]), &[("Op", json!([wait(10), ["flow.stop", {}]]))], &[]));
    ok(&result);
    assert!(result.duration_ms < 2000.0);
    position(&lines, "Op: gone");
}

#[test]
fn stopping_the_run_stops_everything() {
    let ops = [("A", json!([forever(json!([wait(1000)]))])), ("B", json!([["task.wait", { "task": "A" }]]))];
    let session = Session::start(project(json!([task("A", json!({})), task("B", json!({})), log("ready"), ["task.wait", { "task": "" }]]), &ops, &[]), &[]);
    session.until("main: ready");
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(session.tasks.count(), 2);
    session.control.stop();
    assert_eq!(session.end().status, RunStatus::Stopped);
}

#[test]
fn stop_one_from_outside() {
    let session = Session::start(project(json!([task("A", json!({})), ["task.wait", { "task": "A" }], log("on")]), &[("A", json!([forever(json!([wait(1000)]))]))], &[]), &[]);
    session.until("main: Started the task \"A\"");
    let info = session.lists.lock()[0][0].clone();
    assert_eq!((&*info.name, info.paused), ("A", false));
    session.tasks.stop_one(info.id);
    ok(&session.end());
    position(&session.lines.lock(), "main: on");
}

#[test]
fn control_steps_and_conditions() {
    let show = || json!(["flow.log", { "message": "${task_running(\"tick\")} ${tasks_running()} ${n > 0}" }]);
    let main = json!([
        show(),
        task("Tick", json!({})),
        wait(40),
        show(),
        ["task.pause", { "task": "Tick" }],
        wait(20),
        set("before", "n"),
        wait(40),
        ["flow.log", { "message": "paused: ${before == n}" }],
        ["task.resume", { "task": "tick " }],
        wait(40),
        ["flow.log", { "message": "resumed: ${before < n}" }],
        ["task.stop", { "task": "Tick" }],
        show(),
        ["task.stop", { "task": "Tick" }]
    ]);
    let (result, lines) = run(project(main, &[("Tick", json!([forever(json!([set("n", "n + 1"), wait(3)]))]))], &["n", "before"]));
    ok(&result);
    let main: Vec<&str> = lines.iter().filter_map(|l| l.strip_prefix("main: ")).filter(|l| l.contains("rue") || l.contains("alse")).filter(|l| !l.starts_with("Log ") && !l.contains('=')).collect();
    assert_eq!(main, ["false 0 false", "true 1 true", "paused: true", "resumed: true", "false 0 true"]);
    position(&lines, "main: The task \"Tick\" is not running.");
}

#[test]
fn waiting_has_an_end() {
    let op = || ("Op", json!([wait(5000)]));
    let (result, lines) = run(project(json!([task("Op", json!({ "taskEnd": "stop" })), ["task.wait", { "task": "Op", "timeoutMs": 30, "onError": "continue", "errorTo": "" }], log("on")]), &[op()], &[]));
    ok(&result);
    position(&lines, "main: on");
    let (result, _) = run(project(json!([task("Op", json!({})), ["task.wait", { "task": "Op", "timeoutMs": 30 }]]), &[op()], &[]));
    assert_eq!(result.error.as_deref(), Some("Wait for task: Waiting for the task \"Op\" took longer than 30ms."));
}

#[test]
fn waiting_for_each_other_is_an_error() {
    let ops = [("A", json!([wait(20), ["task.wait", { "task": "B" }]])), ("B", json!([wait(20), ["task.wait", { "task": "A" }]]))];
    let (result, _) = run(project(json!([task("A", json!({})), task("B", json!({}))]), &ops, &[]));
    assert!(result.error.as_deref().unwrap().contains("would never end"), "{result:?}");
    // The same when the only one that could resume it waits.
    let main = json!([task("A", json!({})), ["task.pause", { "task": "A" }], ["task.wait", { "task": "A" }]]);
    let (result, _) = run(project(main, &[("A", json!([wait(5), log("x"), wait(5)]))], &[]));
    assert!(result.error.as_deref().unwrap().contains("would never end"), "{result:?}");
    // Nothing is left that could resume it, which is fine at the end.
    let main = json!([task("A", json!({})), ["task.pause", { "task": "A" }]]);
    let (result, lines) = run(project(main, &[("A", json!([wait(30), log("x")]))], &[]));
    ok(&result);
    position(&lines, "main: Only paused tasks were left, so the macro ended: \"A\".");
}

#[test]
fn at_most_32() {
    let main = json!([["flow.loop", { "count": 33 }, [task("Op", json!({ "taskAgain": "another" }))]]]);
    let (result, _) = run(project(main, &[("Op", json!([wait(5000)]))], &[]));
    assert_eq!(result.error.as_deref(), Some("32 tasks are already running, so \"Op\" cannot start."));
}

/// Whether nobody else did anything between the first and the last input of each step.
fn undisturbed(lines: &[String], first: &str, last: &str) -> bool {
    let input: Vec<(&str, &str)> = lines.iter().filter_map(|l| l.split_once(": ")).filter(|(_, what)| ["move", "down", "up", "key"].iter().any(|k| what.starts_with(k))).collect();
    let mut holder: Option<&str> = None;
    for (who, what) in input {
        if holder.is_some_and(|h| h != who) {
            return false;
        }
        if what == first {
            holder = Some(who);
        } else if what == last {
            holder = None;
        }
    }
    true
}

#[test]
fn clicks_and_keys_do_not_mix() {
    let click = json!([["flow.loop", { "count": 15 }, [["mouse.click", { "moveFirst": true, "x": 1, "y": 1, "holdMs": 1 }]]]]);
    let start = |i: u32| task("Click", json!({ "taskName": format!("C{i}") }));
    let (result, lines) = run(project(json!([start(1), start(2), start(3)]), &[("Click", click)], &[]));
    ok(&result);
    assert_eq!(lines.iter().filter(|l| l.ends_with(": down")).count(), 45);
    assert!(undisturbed(&lines, "move 1,1", "up"), "{lines:#?}");
    let changes = lines.windows(2).filter(|w| w[0].split(':').next() != w[1].split(':').next()).count();
    assert!(changes > 20, "they take turns");
}

#[test]
fn keeping_mouse_and_keyboard() {
    let combo = json!([["key.press", { "key": "A", "holdMs": 0 }], wait(8), ["key.press", { "key": "Z", "holdMs": 0 }]]);
    let main = || json!([task("Combo", json!({ "taskName": "1" })), task("Combo", json!({ "taskName": "2" })), task("Combo", json!({ "taskName": "3" }))]);
    let mut mac = project(main(), &[("Combo", combo.clone())], &[]);
    mac.operations[0].keep_input = true;
    let (result, lines) = run(mac);
    ok(&result);
    assert!(undisturbed(&lines, "key +A", "key -Z"), "{lines:#?}");
    let (_, lines) = run(project(main(), &[("Combo", combo)], &[]));
    assert!(!undisturbed(&lines, "key +A", "key -Z"));
}

#[test]
fn waiting_lends_mouse_and_keyboard() {
    // "Outer" keeps the keyboard, but "Inner", which it waits for, needs it.
    let ops = [("Outer", json!([task("Inner", json!({})), ["task.wait", { "task": "Inner" }], ["key.press", { "key": "B", "holdMs": 0 }]])), ("Inner", json!([["key.press", { "key": "A", "holdMs": 0 }]]))];
    let mut mac = project(json!([["custom.run", { "target": "Outer" }]]), &ops, &[]);
    mac.operations[0].keep_input = true;
    let (result, lines) = run(mac);
    ok(&result);
    assert!(position(&lines, "Inner: key -A") < position(&lines, "main: key +B"));
}

#[test]
fn a_breakpoint_pauses_all_tasks() {
    let ops = [("A", json!([log("a1"), log("a2"), log("a3")])), ("Tick", json!([forever(json!([set("n", "n + 1"), wait(2)]))]))];
    let main = json!([task("Tick", json!({ "taskEnd": "stop" })), task("A", json!({})), ["task.wait", { "task": "A" }], log("x"), log("y")]);
    let session = Session::start(project(main, &ops, &["n"]), &["A1"]);
    let count = |info: &PauseInfo| format!("{:?}", info.variables.iter().find(|v| &*v.name == "n").unwrap().value);
    let first = session.pause();
    assert_eq!((&*first.node_id, first.reason, first.task.as_deref()), ("A1", PauseReason::Breakpoint, Some("A")));
    std::thread::sleep(Duration::from_millis(40));
    // "Tick" may finish the step it was in.
    assert!(session.debugger.resume(Resume::Step));
    let second = session.pause();
    assert_eq!((&*second.node_id, second.reason, second.task.as_deref()), ("A2", PauseReason::Step, Some("A")));
    let number = |text: String| text.chars().filter(|c| c.is_ascii_digit() || *c == '.').collect::<String>().parse::<f64>().unwrap();
    assert!(number(count(&second)) - number(count(&first)) < 6.0, "it was held: {} {}", count(&first), count(&second));
    // After the last step of the task, stepping goes on elsewhere.
    assert!(session.debugger.resume(Resume::Step));
    assert_ne!(session.pause().task.as_deref(), Some("A"));
    assert!(session.debugger.resume(Resume::Continue));
    ok(&session.end());
}

#[test]
fn stopping_a_paused_task() {
    let main = json!([task("A", json!({})), wait(30), log("on")]);
    let session = Session::start(project(main, &[("A", json!([log("a"), log("b")]))], &[]), &["A1"]);
    session.pause();
    let id = session.lists.lock()[0][0].id;
    session.tasks.stop_one(id);
    ok(&session.end());
    position(&session.lines.lock(), "main: on");
}

#[test]
fn many_tasks_one_after_another() {
    let main = json!([["flow.loop", { "count": 500 }, [task("Op", json!({ "taskAgain": "restart" })), ["task.wait", { "task": "Op" }]]], ["flow.log", { "message": "${n}" }]]);
    let (result, lines) = run(project(main, &[("Op", json!([set("n", "n + 1")]))], &["n"]));
    ok(&result);
    position(&lines, "main: 500");
}

#[test]
fn problems_are_found_before_a_run() {
    let issues = |mac: &Macro| validate::errors(mac).into_iter().map(|i| i.message).collect::<Vec<_>>();
    let op = || ("Op", json!([wait(1)]));
    let named = |name: &str| project(json!([task("Op", json!({ "taskName": "Mine" })), ["task.stop", { "task": name }]]), &[op()], &[]);
    assert_eq!(issues(&named("mine ")), Vec::<String>::new());
    assert_eq!(issues(&named("")), Vec::<String>::new());
    assert!(issues(&named("Op"))[0].contains("No step starts a task named \"Op\"."));
    // A task may start itself again; a normal call may not.
    assert_eq!(issues(&project(json!([task("Op", json!({}))]), &[("Op", json!([task("Op", json!({ "taskAgain": "restart" }))]))], &[])), Vec::<String>::new());
    assert!(!issues(&project(json!([task("Op", json!({}))]), &[("Op", json!([["custom.run", { "target": "Op" }]]))], &[])).is_empty());
    // Results need a variable that still exists when the task ends.
    let def = |name: &str| serde_json::from_value(json!({ "id": name, "name": name, "type": "number", "value": 0 })).unwrap();
    let mut mac = project(json!([task("Op", json!({ "results": { "o": "v" } }))]), &[op()], &["v"]);
    mac.operations[0].info.outputs = vec![def("o")];
    assert_eq!(issues(&mac), Vec::<String>::new());
    mac.entry.variables = vec![def("v")];
    mac.variables.clear();
    assert!(issues(&mac)[0].contains("can only store its results in shared variables"));
}

#[test]
fn saved_with_the_macro() {
    let mut mac = project(json!([task("Op", json!({ "taskName": "Mine" })), ["task.stop", { "task": "Mine" }]]), &[("Op", json!([wait(1)]))], &[]);
    mac.operations[0].keep_input = true;
    let raw = serde_json::to_value(&mac).unwrap();
    assert_eq!(raw["operations"][0]["keepInput"], true);
    assert_eq!(serde_json::to_value(io::sanitize(&raw, None).unwrap().mac).unwrap(), raw);
}
