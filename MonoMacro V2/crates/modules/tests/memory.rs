//! Memory steps through the modules of a run. The reading itself is tested in
//! `crates/memory/tests/memory.rs`.

mod common;

use common::{result, value, Bench};
use monomacro_core::access::{Access, MemoryAccess};
use monomacro_core::control::Control;
use monomacro_core::expr::Value;
use monomacro_modules::Modules;
use serde_json::{json, Value as Json};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Ends with the test.
struct Program(Child);

impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Starts a copy of the command prompt, so that others that are running do not matter.
fn start(folder: &Bench) -> (Program, String) {
    let path = folder.path("program.exe");
    std::fs::copy(format!("{}\\System32\\cmd.exe", std::env::var("SystemRoot").unwrap()), &path).unwrap();
    let program = Program(Command::new(&path).arg("/K").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
    (program, path.to_string_lossy().into_owned())
}

/// A run with the given permission. `everything` allows all files and networks.
fn bench(enabled: bool, apps: Vec<String>, everything: bool) -> Bench {
    let mut bench = Bench::new();
    let access = Access { all_files: everything, sites: if everything { vec!["*".into()] } else { vec![] }, memory: MemoryAccess { enabled, apps }, ..Default::default() };
    bench.control = Arc::new(Control::default());
    bench.modules = Modules::new(&bench.control, access, &bench.dir, Box::new(|_| Err("not set up".into())), false);
    bench
}

fn select() -> Json {
    json!({ "app": "program.exe", "process": "main" })
}

fn header() -> Json {
    json!({ "process": "main", "address": "program.exe+0x0", "dataType": "text", "length": 2 })
}

#[test]
fn needs_both_permissions() {
    let folder = Bench::new();
    let (_program, path) = start(&folder);
    // "Allow all files" and "Allow all networks" do not include memory
    bench(false, vec![], true).fail("memory.select", select(), "Turn on memory access");
    bench(false, vec![path.clone()], true).fail("memory.select", select(), "Turn on memory access");
    bench(true, vec![], true).fail("memory.select", select(), "Approve");
    bench(true, vec![path.clone()], false).ok("memory.select", select());
}

#[test]
fn tasks_of_a_run_share_processes_and_monitors() {
    let folder = Bench::new();
    let (_program, path) = start(&folder);
    let mut main = bench(true, vec![path.clone()], false);
    main.ok("memory.select", select());
    let mut task = main.task();
    let read = task.ok("memory.read", header());
    assert_eq!(value(&read, "value"), Value::Text("MZ".into()));
    assert!(result(&read).contains("\"changed\":false"), "{}", result(&read));

    let mut watch = header();
    watch["monitor"] = json!("watch");
    task.ok("memory.monitor", watch);
    main.fail("memory.wait", json!({ "monitor": "watch", "timeoutMs": 50 }), "change");
    main.ok("memory.stop", json!({ "monitor": "watch" }));

    // Another run has nothing open
    bench(true, vec![path.clone()], false).fail("memory.read", header(), "main");
}

#[test]
fn stopping_ends_the_wait() {
    let folder = Bench::new();
    let (_program, path) = start(&folder);
    let mut main = bench(true, vec![path.clone()], false);
    main.ok("memory.select", select());
    let mut watch = header();
    watch["monitor"] = json!("watch");
    main.ok("memory.monitor", watch);
    let control = main.control.clone();
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        control.stop();
    });
    let started = Instant::now();
    assert!(matches!(main.run("memory.wait", json!({ "monitor": "watch", "timeoutMs": 60_000 })), Err(monomacro_core::engine::Fault::Stopped)));
    assert!(started.elapsed() < Duration::from_secs(5));
    stopper.join().unwrap();
}
