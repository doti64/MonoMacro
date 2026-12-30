//! Tests with real Windows input. `npm run test:input` runs them.
//!
//! Synthetic input is caught by a hook and thrown away before any program sees
//! it, so the tests do not click or type anywhere.
#![cfg(windows)]

use monomacro_core::actions::{Button, LogLevel};
use monomacro_core::control::Control;
use monomacro_core::debugger::Debugger;
use monomacro_core::engine::{Engine, Fault, Host};
use monomacro_core::io;
use monomacro_core::keys::{normalize_vk, parse_combo, Key};
use monomacro_core::model::RunStatus;
use monomacro_core::program::Program;
use monomacro_win::host::{Output, WindowsHost};
use monomacro_win::hotkeys::{Hotkey, Hotkeys};
use monomacro_win::time::Sleeper;
use monomacro_win::{input, screen};
use serde_json::json;
use std::ptr::null_mut;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentThreadId, GetProcessHandleCount};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Seen {
    Key(u16, bool, bool),
    Unicode(u16, bool),
    Mouse(u32, i32, i32, i32),
}

static SEEN: Mutex<Vec<(Seen, Option<Instant>)>> = Mutex::new(Vec::new());

fn seen() -> Vec<Seen> {
    SEEN.lock().unwrap().drain(..).map(|(s, _)| s).collect()
}

unsafe extern "system" fn catch_key(code: i32, msg: WPARAM, data: LPARAM) -> LRESULT {
    let k = unsafe { &*(data as *const KBDLLHOOKSTRUCT) };
    if code < 0 || k.flags & LLKHF_INJECTED == 0 {
        return unsafe { CallNextHookEx(null_mut(), code, msg, data) };
    }
    let down = k.flags & LLKHF_UP == 0;
    let event = if k.vkCode == 0xe7 { Seen::Unicode(k.scanCode as u16, down) } else { Seen::Key(k.vkCode as u16, k.flags & LLKHF_EXTENDED != 0, down) };
    SEEN.lock().unwrap().push((event, Some(Instant::now())));
    1
}

unsafe extern "system" fn catch_mouse(code: i32, msg: WPARAM, data: LPARAM) -> LRESULT {
    let m = unsafe { &*(data as *const MSLLHOOKSTRUCT) };
    if code < 0 || m.flags & LLMHF_INJECTED == 0 {
        return unsafe { CallNextHookEx(null_mut(), code, msg, data) };
    }
    let event = Seen::Mouse(msg as u32, m.pt.x, m.pt.y, i32::from((m.mouseData >> 16) as i16));
    SEEN.lock().unwrap().push((event, Some(Instant::now())));
    1
}

struct Catcher(u32, Option<std::thread::JoinHandle<()>>);

impl Catcher {
    fn new() -> Catcher {
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || unsafe {
            let k = SetWindowsHookExW(WH_KEYBOARD_LL, Some(catch_key), null_mut(), 0);
            let m = SetWindowsHookExW(WH_MOUSE_LL, Some(catch_mouse), null_mut(), 0);
            assert!(!k.is_null() && !m.is_null());
            let mut msg: MSG = std::mem::zeroed();
            PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
            tx.send(GetCurrentThreadId()).unwrap();
            while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {}
            UnhookWindowsHookEx(k);
            UnhookWindowsHookEx(m);
        });
        let id = rx.recv().unwrap();
        seen();
        Catcher(id, Some(thread))
    }
}

impl Drop for Catcher {
    fn drop(&mut self) {
        // Input is delivered asynchronously; do not let the last events escape.
        std::thread::sleep(Duration::from_millis(50));
        unsafe { PostThreadMessageW(self.0, WM_QUIT, 0, 0) };
        self.1.take().unwrap().join().unwrap();
    }
}

fn settle() -> Vec<Seen> {
    std::thread::sleep(Duration::from_millis(30));
    seen()
}

#[derive(Default)]
struct Log(Arc<Mutex<Vec<String>>>);

impl Output for Log {
    fn for_task(&self, _: u64, _: &Arc<str>) -> Self {
        Log(self.0.clone())
    }
    fn node(&mut self, _: &Arc<str>, _: bool) {}
    fn wants_log(&mut self) -> bool {
        false
    }
    fn log(&mut self, _: LogLevel, _: Option<&Arc<str>>, message: String, _: Duration) {
        self.0.lock().unwrap().push(message);
    }
}

fn host(control: &Arc<Control>) -> (WindowsHost<Log>, Arc<Mutex<Vec<String>>>) {
    let debugger = Debugger::new(control.clone(), vec![], false, Box::new(|_| {}), Box::new(|| {}));
    let log = Log::default();
    let lines = log.0.clone();
    let modules = monomacro_modules::Modules::new(control, Default::default(), std::path::Path::new("C:\\none"), Box::new(|_| Err("none".into())), false);
    (WindowsHost::new(control.clone(), Arc::new(debugger), log, modules, None), lines)
}

#[test]
#[ignore = "uses real input"]
fn every_key_arrives_as_itself() {
    let _catch = Catcher::new();
    let names = ('A'..='Z').chain('0'..='9').map(String::from).chain((1..=24).map(|i| format!("F{i}")));
    let named = "Backspace Tab Enter Pause CapsLock Esc Space PageUp PageDown End Home Left Up Right Down PrintScreen Insert Delete Win \
                 NumLock ScrollLock Shift Ctrl Alt NumpadMultiply NumpadAdd NumpadSubtract NumpadDecimal NumpadDivide";
    let mut wrong = vec![];
    for name in names.chain(named.split_whitespace().map(String::from)) {
        let Key { vk, extended } = parse_combo(&name).unwrap().main().key;
        input::key(Key { vk, extended }, true).unwrap();
        input::key(Key { vk, extended }, false).unwrap();
        let got = settle();
        let ok = matches!(got[..], [Seen::Key(a, _, true), Seen::Key(b, _, false)] if normalize_vk(a) == vk && a == b);
        // Without NumLock the decimal key is Delete.
        if !ok && !(name == "NumpadDecimal" && matches!(got[..], [Seen::Key(0x2e, ..), ..])) {
            wrong.push(format!("{name}: {got:x?}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
#[ignore = "uses real input"]
fn mouse_moves_hit_the_exact_pixel() {
    let _catch = Catcher::new();
    let (left, top, width, height) = screen::bounds();
    let mut wrong = vec![];
    for i in 0..400 {
        let (x, y) = (left + (i * 7919) % width, top + (i * 6007) % height);
        input::move_to(x, y).unwrap();
        std::thread::sleep(Duration::from_millis(1));
        match seen()[..] {
            [Seen::Mouse(WM_MOUSEMOVE, gx, gy, _)] if (gx, gy) == (x, y) => {}
            ref got => wrong.push(format!("({x}, {y}): {got:?}")),
        }
    }
    assert!(wrong.is_empty(), "{} wrong on {:?}: {:#?}", wrong.len(), screen::bounds(), &wrong[..wrong.len().min(8)]);
}

#[test]
#[ignore = "uses real input"]
fn buttons_wheel_and_text() {
    let _catch = Catcher::new();
    for b in [Button::Left, Button::Right, Button::Middle] {
        input::button(b, true).unwrap();
        input::button(b, false).unwrap();
    }
    input::wheel(120).unwrap();
    input::wheel(-120).unwrap();
    let kinds: Vec<(u32, i32)> = settle().iter().map(|s| if let Seen::Mouse(m, _, _, d) = s { (*m, *d) } else { (0, 0) }).collect();
    let buttons = [WM_LBUTTONDOWN, WM_LBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP].map(|m| (m, 0));
    assert_eq!(kinds, [&buttons[..], &[(WM_MOUSEWHEEL, 120), (WM_MOUSEWHEEL, -120)]].concat());

    let control = Arc::new(Control::default());
    let (mut h, _) = host(&control);
    h.type_text("é🎮\r\n", Duration::ZERO).unwrap();
    let want: Vec<Seen> = "é🎮".encode_utf16().flat_map(|u| [Seen::Unicode(u, true), Seen::Unicode(u, false)]).collect();
    let mut got = settle();
    let enter = got.split_off(want.len());
    assert_eq!(got, want);
    assert_eq!(enter, [Seen::Key(0x0d, false, true), Seen::Key(0x0d, false, false)]);
}

#[test]
#[ignore = "uses real input"]
fn typing_stops_at_once_and_held_keys_are_released() {
    let _catch = Catcher::new();
    let control = Arc::new(Control::default());
    let (mut h, lines) = host(&control);
    h.key(Key { vk: 0x57, extended: false }, true).unwrap();
    h.mouse_button(Button::Right, true).unwrap();
    let c = control.clone();
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        c.stop();
        Instant::now()
    });
    assert_eq!(h.type_text(&"x".repeat(500), Duration::from_millis(40)), Err(Fault::Stopped));
    let late = Instant::now().saturating_duration_since(stopper.join().unwrap());
    assert!(late < Duration::from_millis(20), "{late:?}");
    settle();
    drop(h);
    let got = settle();
    assert_eq!(got.len(), 2, "{got:?}");
    assert!(got.contains(&Seen::Key(0x57, false, false)));
    assert_eq!(lines.lock().unwrap()[..], ["Released W, right mouse button, which the macro was still holding."]);
}

#[test]
#[ignore = "uses real input"]
fn input_without_waits_is_paced() {
    let _catch = Catcher::new();
    let control = Arc::new(Control::default());
    let (mut h, _) = host(&control);
    let started = Instant::now();
    for _ in 0..1000 {
        h.wheel(120).unwrap();
    }
    let time = started.elapsed();
    assert!((Duration::from_millis(800)..Duration::from_millis(2500)).contains(&time), "{time:?}");
    settle();
}

#[test]
#[ignore = "uses real input"]
fn waits_are_precise_and_stoppable() {
    let control = Arc::new(Control::default());
    let sleeper = Sleeper::new(control.clone());
    let mut late: Vec<Duration> = (0..200)
        .map(|_| {
            let t = Instant::now();
            assert!(sleeper.sleep(Duration::from_millis(5)));
            t.elapsed().checked_sub(Duration::from_millis(5)).expect("woke up early")
        })
        .collect();
    late.sort();
    println!("late by: median {:?}, 95% {:?}", late[100], late[190]);
    assert!(late[100] < Duration::from_millis(1), "{:?}", late[100]);

    let c = control.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        c.stop();
    });
    let t = Instant::now();
    assert!(!sleeper.sleep(Duration::from_secs(3600)));
    assert!(t.elapsed() < Duration::from_millis(80));
}

#[test]
#[ignore = "uses real input"]
fn pixels_and_cursor() {
    let (left, top, width, _) = screen::bounds();
    let (x, y) = input::cursor().unwrap();
    screen::pixel(x, y).unwrap();
    assert_eq!(screen::pixel(left + width + 500, top), Err(screen::PixelError::Outside));
}

#[test]
#[ignore = "uses real input"]
fn hotkeys_work_and_are_released() {
    let (tx, rx) = mpsc::channel();
    let (taken_tx, taken) = mpsc::channel();
    let keys = Hotkeys::start(move |k| tx.send(k).unwrap(), move |k| taken_tx.send(k).unwrap()).unwrap();
    keys.set(&[Hotkey::Run]);
    if taken.recv_timeout(Duration::from_millis(200)).is_ok() {
        println!("F9 belongs to another program; skipped");
        return;
    }
    let f9 = Key { vk: 0x78, extended: false };
    input::key(f9, true).unwrap();
    input::key(f9, false).unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(1)), Ok(Hotkey::Run));
    keys.set(&[]);
    std::thread::sleep(Duration::from_millis(50));
    let _catch = Catcher::new();
    input::key(f9, true).unwrap();
    input::key(f9, false).unwrap();
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
}

/// Runs many times faster than real macros to show leaks early.
#[test]
#[ignore = "uses real input"]
fn long_runs_do_not_leak() {
    let _catch = Catcher::new();
    let mac = json!({
        "actions": [
            { "id": "l", "type": "flow.loop", "params": { "mode": "infinite" } },
            { "id": "k", "type": "key.press", "params": { "key": "Ctrl+F13", "holdMs": 0 } },
            { "id": "i", "type": "flow.if", "params": { "condition": { "type": "pixel", "x": 5, "y": 5 } } },
            { "id": "v", "type": "var.set", "params": { "name": "label", "value": "\"n\" + n" } },
            { "id": "n", "type": "var.set", "params": { "name": "n", "value": "n + 1" } },
            { "id": "w", "type": "flow.wait", "params": { "ms": 1 } },
        ],
        "connections": [
            { "from": "l", "fromPort": "body", "to": "k" }, { "from": "k", "fromPort": "out", "to": "i" },
            { "from": "i", "fromPort": "out", "to": "v" }, { "from": "v", "fromPort": "out", "to": "n" }, { "from": "n", "fromPort": "out", "to": "w" },
        ],
        "entry": { "id": "main" },
        "variables": [{ "id": "a", "name": "n", "type": "number", "value": 0 }, { "id": "b", "name": "label", "type": "text", "value": "" }],
    });
    let program = Program::compile(&io::sanitize(&mac, None).unwrap().mac);
    let control = Arc::new(Control::default());
    let c = control.clone();
    let thread = std::thread::spawn(move || {
        let (mut h, _) = host(&c);
        Engine::new(&program, &mut h, &c, None).run()
    });
    let usage = || unsafe {
        use windows_sys::Win32::System::ProcessStatus::*;
        let mut handles = 0;
        GetProcessHandleCount(GetCurrentProcess(), &mut handles);
        let mut m: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        K32GetProcessMemoryInfo(GetCurrentProcess(), &mut m, size_of::<PROCESS_MEMORY_COUNTERS>() as u32);
        SEEN.lock().unwrap().clear();
        (handles, m.PagefileUsage / 1024)
    };
    std::thread::sleep(Duration::from_secs(4));
    let before = usage();
    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(500));
        usage();
    }
    let after = usage();
    control.stop();
    let result = thread.join().unwrap();
    println!("{before:?} → {after:?} (handles, KiB) after {} steps", result.steps);
    assert_eq!((result.status, result.error), (RunStatus::Stopped, None));
    assert!(after.0 <= before.0 + 2 && after.1 <= before.1 + 512, "{before:?} → {after:?}");
}
