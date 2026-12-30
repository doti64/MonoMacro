//! Reads the memory of a program that this test starts: a copy of itself,
//! because it never reads its own file.

use monomacro_core::access::MemoryAccess;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::{self, Call, Reply};
use monomacro_memory::Memory;
use serde_json::{json, Value as Json};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Memory::{VirtualAlloc, VirtualQuery, MEMORY_BASIC_INFORMATION, MEM_COMMIT, MEM_RESERVE, PAGE_GUARD, PAGE_READWRITE};

const TARGET: &str = "MONOMACRO_MEMORY_TARGET";

#[repr(C)]
struct Known {
    number: i32,
    float: f32,
    large: u64,
    text: [u8; 8],
    wide: [u16; 4],
    pointer: u64,
    not_a_number: f32,
    flag: bool,
    guard: u64,
}

/// A page that raises an alarm once when someone touches it. Programs use it to let their stack grow.
fn guard_page() -> u64 {
    unsafe { VirtualAlloc(std::ptr::null(), 4096, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE | PAGE_GUARD) as u64 }
}

fn is_guarded(page: u64) -> bool {
    let mut info = MEMORY_BASIC_INFORMATION::default();
    unsafe { VirtualQuery(page as *const _, &mut info, size_of::<MEMORY_BASIC_INFORMATION>()) };
    info.Protect & PAGE_GUARD != 0
}

/// Not a test: what the other process does.
#[test]
#[ignore = "started by the other tests"]
fn target() {
    if std::env::var_os(TARGET).is_none() {
        return;
    }
    let known = Box::leak(Box::new(Known { number: 100, float: 0.1, large: u64::MAX - 1, text: *b"Hero\0xyz", wide: [0x48, 0xE9, 0, 0x78], pointer: 0, not_a_number: f32::NAN, flag: true, guard: guard_page() }));
    let known: *mut Known = known;
    unsafe { (*known).pointer = known as u64 };
    println!("@{}", known as u64);
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        if line == "guard" {
            println!("@{}", u8::from(is_guarded(unsafe { (*known).guard })));
            continue;
        }
        let Ok(value) = line.parse() else { break };
        unsafe { std::ptr::write_volatile(&raw mut (*known).number, value) };
        println!("@0");
    }
    std::process::exit(0);
}

/// A folder of its own with copies of this program.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("monomacro-memory-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        Folder(dir)
    }

    fn program(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
        path
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        // Windows needs a moment to let go of a program that has ended.
        for _ in 0..50 {
            if std::fs::remove_dir_all(&self.0).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

struct Program {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    known: u64,
}

impl Program {
    fn start(path: &Path) -> Program {
        let mut child = Command::new(path)
            .args(["--exact", "target", "--ignored", "--nocapture"])
            .env(TARGET, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (input, output) = (child.stdin.take().unwrap(), BufReader::new(child.stdout.take().unwrap()));
        let mut program = Program { child, input, output, known: 0 };
        program.known = program.answer();
        program
    }

    fn answer(&mut self) -> u64 {
        loop {
            let mut line = String::new();
            assert!(self.output.read_line(&mut line).unwrap() > 0, "the program has ended");
            if let Some((_, number)) = line.split_once('@') {
                return number.trim().parse().unwrap();
            }
        }
    }

    /// Returns after the number has changed.
    fn set(&mut self, number: i32) {
        writeln!(self.input, "{number}").unwrap();
        self.answer();
    }

    fn is_guarded(&mut self) -> bool {
        writeln!(self.input, "guard").unwrap();
        self.answer() == 1
    }

    fn at(&self, offset: usize) -> String {
        format!("0x{:X}", self.known + offset as u64)
    }

    fn number(&self) -> String {
        self.at(std::mem::offset_of!(Known, number))
    }

    fn end(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        self.end();
    }
}

fn approve(apps: &[&Path]) -> Memory {
    Memory::new(MemoryAccess { enabled: true, apps: apps.iter().map(|p| p.to_string_lossy().into_owned()).collect() })
}

/// Goes the same way as a step of a macro.
fn run(memory: &Memory, kind: &str, params: Json) -> Result<Reply, String> {
    let Call::Memory(step) = modules::build(kind, params.as_object().unwrap())? else { panic!("{kind}") };
    match memory.run(&step, &|| false) {
        Ok(reply) => Ok(reply),
        Err(Fault::Failed(message)) => Err(message),
        Err(Fault::Stopped) => panic!("stopped"),
    }
}

fn get(reply: &Reply, key: &str) -> Value {
    reply.values.iter().find(|(k, _)| *k == key).unwrap_or_else(|| panic!("no {key}")).1.clone()
}

fn result(reply: &Reply) -> Json {
    serde_json::from_str(&get(reply, "result").to_text()).unwrap()
}

fn problem(memory: &Memory, kind: &str, params: Json) -> String {
    run(memory, kind, params).map(|r| r.failure.unwrap_or_default()).unwrap_or_else(|e| e)
}

#[test]
fn nothing_works_without_permission() {
    let folder = Folder::new();
    let (path, other) = (folder.program("a\\mm-target-1.exe"), folder.program("b\\mm-target-1.exe"));
    let program = Program::start(&path);
    let select = json!({ "process": "p", "app": "MM-Target-1.exe" });

    // Approved, but not turned on
    let off = Memory::new(MemoryAccess { enabled: false, apps: vec![path.to_string_lossy().into_owned()] });
    for (kind, params) in [("memory.select", select.clone()), ("memory.read", json!({ "process": "p", "address": program.number() })), ("memory.wait", json!({ "monitor": "m" }))] {
        assert!(problem(&off, kind, params).contains("Turn on memory access"), "{kind}");
    }
    // Turned on, but not approved
    let e = problem(&approve(&[Path::new("C:\\x\\other.exe")]), "memory.select", select.clone());
    assert!(e.contains("Approve the application"), "{e}");
    // Another file of the same name
    let e = problem(&approve(&[&other]), "memory.select", select.clone());
    assert!(e.contains("not from the approved file"), "{e}");
    // MonoMacro itself
    let own = std::env::current_exe().unwrap();
    let e = problem(&approve(&[&own]), "memory.select", json!({ "process": "p", "app": own.file_name().unwrap().to_string_lossy() }));
    assert!(e.contains("MonoMacro itself"), "{e}");

    let memory = approve(&[&path]);
    let e = problem(&memory, "memory.read", json!({ "process": "p", "address": program.number() }));
    assert!(e.contains("No process is selected as \"p\""), "{e}");
    assert_eq!(get(&run(&memory, "memory.select", select).unwrap(), "pid"), Value::Num(program.child.id().into()));
}

#[test]
fn values_of_all_types() {
    let folder = Folder::new();
    let path = folder.program("mm-target-2.exe");
    let mut program = Program::start(&path);
    let memory = approve(&[&path]);
    let selected = result(&run(&memory, "memory.select", json!({ "process": "p", "app": "mm-target-2.exe" })).unwrap());
    assert_eq!((&selected["name"], &selected["bits"]), (&json!("mm-target-2.exe"), &json!(64)));

    let read = |address: String, kind: &str, length: usize| run(&memory, "memory.read", json!({ "process": "p", "address": address, "dataType": kind, "length": length }));
    let value = |offset, kind, length| get(&read(program.at(offset), kind, length).unwrap(), "value");
    use std::mem::offset_of;
    assert_eq!(value(offset_of!(Known, number), "int32", 1), Value::Num(100.0));
    assert_eq!(value(offset_of!(Known, number), "bytes", 4), "64 00 00 00".into());
    assert_eq!(value(offset_of!(Known, float), "float", 1), Value::Num(0.1));
    assert_eq!(value(offset_of!(Known, large), "uint64", 1), "18446744073709551614".into());
    assert_eq!(value(offset_of!(Known, large), "int64", 1), Value::Num(-2.0));
    assert_eq!(value(offset_of!(Known, text), "text", 64), "Hero".into());
    assert_eq!(value(offset_of!(Known, wide), "text16", 8), "Hé".into());
    assert_eq!(value(offset_of!(Known, pointer), "pointer", 1), program.at(0).as_str().into());
    assert_eq!(value(offset_of!(Known, flag), "boolean", 1), Value::Bool(true));
    let e = read(program.at(offset_of!(Known, not_a_number)), "float", 1).unwrap_err();
    assert!(e.contains("not a usable number"), "{e}");

    // Counted from the program file, however it is written. "MZ" is how every program begins.
    let start = get(&read("MM-TARGET-2.exe + 0x0".into(), "text", 2).unwrap(), "value");
    assert_eq!(start, "MZ".into());
    assert_eq!(result(&read("mm-target-2.exe+0".into(), "int8", 1).unwrap())["address"], selected["base"]);
    // Not in use, not the program's, behind the end, and unknown
    for (address, want) in [
        ("0x10000000000", "nothing to read"), ("0x7FFFFFFFFFFF", "outside the memory"), ("mm-target-2.exe+0x7FFFFFFF", "behind the end"), ("gone.dll+0", "has not loaded gone.dll"),
    ] {
        let e = read(address.into(), "int32", 1).unwrap_err();
        assert!(e.contains(want), "{address}: {e}");
    }

    // Reading must not even set off a guard page
    let guard = value(offset_of!(Known, guard), "pointer", 1).to_text().into_owned();
    assert!(program.is_guarded());
    assert!(read(guard, "int32", 1).unwrap_err().contains("nothing to read"));
    assert!(program.is_guarded());

    // Compared with the last read of the same place and type
    let number = program.number();
    let read = || read(number.clone(), "int32", 1).unwrap();
    assert_eq!((get(&read(), "changed"), get(&read(), "difference")), (Value::Bool(false), Value::Num(0.0)));
    program.set(75);
    // Selecting the same process again does not forget
    run(&memory, "memory.select", json!({ "process": "p", "app": "mm-target-2.exe" })).unwrap();
    let reply = read();
    let shown = [get(&reply, "value"), get(&reply, "previous"), get(&reply, "changed"), get(&reply, "difference")];
    assert_eq!(shown, [Value::Num(75.0), Value::Num(100.0), Value::Bool(true), Value::Num(-25.0)]);
    assert_eq!(
        result(&reply),
        json!({ "value": 75, "previous": 100, "changed": true, "difference": -25, "type": "int32", "address": number, "process": "mm-target-2.exe" })
    );
    assert_eq!(get(&read(), "changed"), Value::Bool(false));

    program.end();
    let e = problem(&memory, "memory.read", json!({ "process": "p", "address": number }));
    assert!(e.contains("mm-target-2.exe has ended"), "{e}");
    let e = problem(&memory, "memory.select", json!({ "process": "p", "app": "mm-target-2.exe" }));
    assert!(e.contains("is not running"), "{e}");
}

#[test]
fn monitors() {
    let folder = Folder::new();
    let path = folder.program("mm-target-3.exe");
    let mut program = Program::start(&path);
    let memory = approve(&[&path]);
    run(&memory, "memory.select", json!({ "process": "p", "app": "mm-target-3.exe" })).unwrap();
    let start = |name: &str, address: String, when: &str| run(&memory, "memory.monitor", json!({ "monitor": name, "process": "p", "address": address, "when": when, "everyMs": 10 }));
    let wait = |name: &str, ms: u32| run(&memory, "memory.wait", json!({ "monitor": name, "timeoutMs": ms }));
    // A wrong address is noticed at once
    assert!(start("m", "0x10000000000".into(), "changes").unwrap_err().contains("nothing to read"));
    assert!(wait("m", 10).unwrap_err().contains("no memory monitor \"m\""));

    start("all", program.number(), "changes").unwrap();
    start("up", program.number(), "increases").unwrap();
    let nothing = wait("all", 30).unwrap();
    assert!(nothing.failure.as_ref().unwrap().contains("Nothing changed"));
    assert_eq!((get(&nothing, "changed"), get(&nothing, "value")), (Value::Bool(false), Value::Num(100.0)));

    // Collected while nobody waits
    for number in [80, 90] {
        program.set(number);
        std::thread::sleep(Duration::from_millis(150));
    }
    let numbers = |r: Reply| (get(&r, "previous"), get(&r, "value"), get(&r, "difference"));
    let num = Value::Num;
    assert_eq!(numbers(wait("all", 5000).unwrap()), (num(100.0), num(80.0), num(-20.0)));
    let second = wait("all", 5000).unwrap();
    assert_eq!((result(&second)["missed"].clone(), result(&second)["changed"].clone()), (json!(0), json!(true)));
    assert_eq!(numbers(second), (num(80.0), num(90.0), num(10.0)));
    assert_eq!(numbers(wait("up", 5000).unwrap()), (num(80.0), num(90.0), num(10.0)));

    // Stopping one wakes up whoever waits for it
    std::thread::scope(|s| {
        let waiting = s.spawn(|| wait("up", 0));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(run(&memory, "memory.stop", json!({ "monitor": "up" })).unwrap().message, "Stopped the memory monitor \"up\"");
        assert!(waiting.join().unwrap().unwrap_err().contains("was stopped"));
    });
    assert!(run(&memory, "memory.stop", json!({ "monitor": "up" })).unwrap().message.contains("is not running"));

    // The last change is still there after the program has ended
    program.set(5);
    std::thread::sleep(Duration::from_millis(150));
    program.end();
    assert_eq!(get(&wait("all", 5000).unwrap(), "value"), num(5.0));
    assert!(wait("all", 5000).unwrap_err().contains("has ended"));
    assert_eq!(run(&memory, "memory.stop", json!({})).unwrap().message, "Stopped 1 memory monitor(s)");
    assert_eq!(run(&memory, "memory.stop", json!({})).unwrap().message, "No memory monitor is running");
}

#[test]
fn stopping_a_run_ends_everything() {
    let folder = Folder::new();
    let path = folder.program("mm-target-4.exe");
    let program = Program::start(&path);
    let memory = approve(&[&path]);
    run(&memory, "memory.select", json!({ "process": "p", "app": "mm-target-4.exe" })).unwrap();
    // The longest pause between checks
    run(&memory, "memory.monitor", json!({ "monitor": "m", "process": "p", "address": program.number(), "everyMs": 60_000 })).unwrap();
    let stop = AtomicBool::new(false);
    let Ok(Call::Memory(step)) = modules::build("memory.wait", json!({ "monitor": "m" }).as_object().unwrap()) else { panic!() };
    let started = Instant::now();
    std::thread::scope(|s| {
        let waiting = s.spawn(|| memory.run(&step, &|| stop.load(Ordering::Relaxed)).err());
        stop.store(true, Ordering::Relaxed);
        assert_eq!(waiting.join().unwrap(), Some(Fault::Stopped));
    });
    drop(memory);
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
}

#[test]
fn several_processes_and_limits() {
    let folder = Folder::new();
    let path = folder.program("mm-target-5.exe");
    let (mut old, new) = (Program::start(&path), Program::start(&path));
    let memory = approve(&[&path]);
    let select = |name: &str, instance: &str| run(&memory, "memory.select", json!({ "process": name, "app": "mm-target-5.exe", "instance": instance }));
    assert!(select("p", "only").unwrap_err().contains("running 2 times"));
    assert_eq!(get(&select("old", "oldest").unwrap(), "pid"), Value::Num(old.child.id().into()));
    assert_eq!(get(&select("new", "newest").unwrap(), "pid"), Value::Num(new.child.id().into()));
    old.end();
    assert_eq!(get(&select("p", "only").unwrap(), "pid"), Value::Num(new.child.id().into()));

    let monitor = |i: usize| run(&memory, "memory.monitor", json!({ "monitor": format!("m{i}"), "process": "new", "address": new.number() }));
    for i in 0..32 {
        monitor(i).unwrap();
    }
    assert!(monitor(32).unwrap_err().contains("at most 32 memory monitors"));
    // The same name replaces the old one
    assert!(monitor(0).unwrap().message.contains("again"));
}

#[test]
fn programs_with_32_bits() {
    let path = Path::new("C:\\Windows\\SysWOW64\\cmd.exe");
    if !path.exists() {
        return eprintln!("skipped: no 32-bit programs");
    }
    // Waits for input. The name is that of many programs, so take the newest.
    let mut child = Command::new(path).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let memory = approve(&[path]);
    let selected = run(&memory, "memory.select", json!({ "process": "p", "app": "cmd.exe", "instance": "newest" }));
    let read = |address: &str, kind: &str| run(&memory, "memory.read", json!({ "process": "p", "address": address, "dataType": kind, "length": 2 }));
    let (start, pointer, outside) = (read("cmd.exe+0", "text"), read("cmd.exe+0", "pointer"), read("0x100000000", "int8"));
    let _ = child.kill();
    let _ = child.wait();
    assert_eq!(result(&selected.unwrap())["bits"], json!(32));
    assert_eq!(get(&start.unwrap(), "value"), "MZ".into());
    // Four bytes
    assert!(get(&pointer.unwrap(), "value").to_text().len() <= 10);
    assert!(outside.unwrap_err().contains("outside the memory"));
}
