//! Global low-level hooks that report what the user does with mouse and keyboard.

use monomacro_core::actions::Button;
use monomacro_core::recorder::Raw;
use std::cell::RefCell;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

pub type Event = (Raw, Instant);

/// Input made by programs, such as a running macro, is not recorded. Remote-control
/// tools make all of theirs that way, so setting this variable includes it.
const RECORD_INJECTED: &str = "MONOMACRO_RECORD_INJECTED";
static IGNORED: AtomicBool = AtomicBool::new(true);

struct Sink {
    events: mpsc::Sender<Event>,
    /// Position and time of the last reported movement.
    last_move: Option<(i32, i32, Instant)>,
}

thread_local! {
    // Low-level hooks are called on the thread that installed them.
    static SINK: RefCell<Option<Sink>> = const { RefCell::new(None) };
}

/// Windows removes hooks that are slow, so this only queues the event.
fn report(raw: Raw, position: Option<(i32, i32)>) {
    let now = Instant::now();
    SINK.with_borrow_mut(|sink| {
        let Some(sink) = sink else { return };
        if let Some((x, y)) = position {
            let moving = matches!(raw, Raw::Move { .. });
            let skip = match sink.last_move {
                Some((lx, ly, _)) if (lx, ly) == (x, y) => true,
                // At most one small movement per 8 ms.
                Some((lx, ly, at)) => moving && (x - lx).abs() < 4 && (y - ly).abs() < 4 && now - at < Duration::from_millis(8),
                None => false,
            };
            if !skip {
                sink.last_move = Some((x, y, now));
                let _ = sink.events.send((Raw::Move { x, y }, now));
            }
            if moving {
                return;
            }
        }
        let _ = sink.events.send((raw, now));
    });
}

unsafe extern "system" fn on_key(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: Windows passes a KBDLLHOOKSTRUCT to keyboard hooks.
        let k = unsafe { &*(data as *const KBDLLHOOKSTRUCT) };
        if k.flags & LLKHF_INJECTED == 0 || !IGNORED.load(Ordering::Relaxed) {
            let down = matches!(message as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
            report(Raw::Key { vk: k.vkCode as u16, down }, None);
        }
    }
    // SAFETY: passes the arguments on unchanged.
    unsafe { CallNextHookEx(null_mut(), code, message, data) }
}

unsafe extern "system" fn on_mouse(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: Windows passes a MSLLHOOKSTRUCT to mouse hooks.
        let m = unsafe { &*(data as *const MSLLHOOKSTRUCT) };
        if m.flags & LLMHF_INJECTED == 0 || !IGNORED.load(Ordering::Relaxed) {
            let (x, y) = (m.pt.x, m.pt.y);
            let button = |button, down| Some(Raw::Button { button, down, x, y });
            let raw = match message as u32 {
                WM_MOUSEMOVE => Some(Raw::Move { x, y }),
                WM_LBUTTONDOWN => button(Button::Left, true),
                WM_LBUTTONUP => button(Button::Left, false),
                WM_RBUTTONDOWN => button(Button::Right, true),
                WM_RBUTTONUP => button(Button::Right, false),
                WM_MBUTTONDOWN => button(Button::Middle, true),
                WM_MBUTTONUP => button(Button::Middle, false),
                WM_MOUSEWHEEL => Some(Raw::Wheel { delta: i32::from((m.mouseData >> 16) as i16) }),
                _ => None,
            };
            if let Some(raw) = raw {
                report(raw, (!matches!(raw, Raw::Wheel { .. })).then_some((x, y)));
            }
        }
    }
    // SAFETY: passes the arguments on unchanged.
    unsafe { CallNextHookEx(null_mut(), code, message, data) }
}

/// Listens until it is dropped.
pub struct Hooks {
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
}

impl Hooks {
    pub fn start(events: mpsc::Sender<Event>) -> Result<Hooks, String> {
        IGNORED.store(std::env::var_os(RECORD_INJECTED).is_none(), Ordering::Relaxed);
        let (ready, started) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("input-hooks".into())
            .spawn(move || {
                SINK.set(Some(Sink { events, last_move: None }));
                listen(&ready);
                SINK.set(None);
            })
            .map_err(|e| e.to_string())?;
        match started.recv() {
            Ok(Ok(thread_id)) => Ok(Hooks { thread_id, thread: Some(thread) }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("The hook thread ended unexpectedly.".into()),
        }
    }
}

impl Drop for Hooks {
    fn drop(&mut self) {
        // SAFETY: a stale thread id only makes the call fail.
        unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn listen(ready: &mpsc::Sender<Result<u32, String>>) {
    // SAFETY: hooks are removed on the same thread, after its message loop ended.
    unsafe {
        let module = GetModuleHandleW(null());
        let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0);
        if keyboard.is_null() {
            let _ = ready.send(Err(format!("Could not install the keyboard hook: {}", crate::last_error())));
            return;
        }
        let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0);
        if mouse.is_null() {
            let _ = ready.send(Err(format!("Could not install the mouse hook: {}", crate::last_error())));
            UnhookWindowsHookEx(keyboard);
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        // Creates the message queue before anyone can post to it.
        PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
        let _ = ready.send(Ok(GetCurrentThreadId()));
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            DispatchMessageW(&msg);
        }
        UnhookWindowsHookEx(mouse);
        UnhookWindowsHookEx(keyboard);
    }
}
