//! Global shortcuts. They have their own thread, so that F8 stops a macro no
//! matter what the rest of the app is doing.

use std::ptr::null_mut;
use std::sync::mpsc;
use std::thread::JoinHandle;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Hotkey {
    /// F8
    Stop,
    /// F9
    Run,
    /// F7
    Pause,
    /// F10
    Step,
    /// Shift+F10
    StepOver,
}

impl Hotkey {
    pub const ALL: [Hotkey; 5] = [Hotkey::Stop, Hotkey::Run, Hotkey::Pause, Hotkey::Step, Hotkey::StepOver];

    pub fn name(self) -> &'static str {
        ["F8", "F9", "F7", "F10", "Shift+F10"][self as usize]
    }

    fn keys(self) -> (HOT_KEY_MODIFIERS, VIRTUAL_KEY) {
        match self {
            Hotkey::Stop => (0, VK_F8),
            Hotkey::Run => (0, VK_F9),
            Hotkey::Pause => (0, VK_F7),
            Hotkey::Step => (0, VK_F10),
            Hotkey::StepOver => (MOD_SHIFT, VK_F10),
        }
    }

    fn bit(self) -> usize {
        1 << self as usize
    }
}

const WM_WANTED: u32 = WM_APP + 1;
const RETRY_MS: u32 = 3000;

pub struct Hotkeys {
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
}

impl Hotkeys {
    /// `pressed` is called on the hotkey thread. `taken` reports a shortcut that
    /// another program holds; it is claimed as soon as that program lets go.
    pub fn start(pressed: impl Fn(Hotkey) + Send + 'static, taken: impl Fn(Hotkey) + Send + 'static) -> Result<Hotkeys, String> {
        let (ready, started) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("hotkeys".into())
            .spawn(move || listen(&ready, &pressed, &taken))
            .map_err(|e| e.to_string())?;
        let thread_id = started.recv().map_err(|_| "The hotkey thread ended unexpectedly.")?;
        Ok(Hotkeys { thread_id, thread: Some(thread) })
    }

    /// Claims exactly these shortcuts and releases all others.
    pub fn set(&self, wanted: &[Hotkey]) {
        let bits = wanted.iter().fold(0, |bits, key| bits | key.bit());
        // SAFETY: a stale thread id only makes the call fail.
        unsafe { PostThreadMessageW(self.thread_id, WM_WANTED, bits, 0) };
    }
}

impl Drop for Hotkeys {
    fn drop(&mut self) {
        // SAFETY: as above.
        unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn listen(ready: &mpsc::Sender<u32>, pressed: &dyn Fn(Hotkey), taken: &dyn Fn(Hotkey)) {
    let (mut wanted, mut held, mut reported) = (0usize, 0usize, 0usize);
    // SAFETY: `msg` is valid for the calls; hotkeys and timer belong to this thread.
    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
        let _ = ready.send(GetCurrentThreadId());
        let timer = SetTimer(null_mut(), 0, RETRY_MS, None);
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            match msg.message {
                WM_HOTKEY => {
                    if let Some(key) = Hotkey::ALL.get(msg.wParam) {
                        pressed(*key);
                    }
                    continue;
                }
                WM_WANTED => wanted = msg.wParam,
                WM_TIMER if wanted != held => {}
                _ => continue,
            }
            for key in Hotkey::ALL {
                let id = key as i32;
                if wanted & key.bit() != 0 && held & key.bit() == 0 {
                    let (modifiers, vk) = key.keys();
                    if RegisterHotKey(null_mut(), id, modifiers | MOD_NOREPEAT, u32::from(vk)) != 0 {
                        held |= key.bit();
                        reported &= !key.bit();
                    } else if reported & key.bit() == 0 {
                        reported |= key.bit();
                        taken(key);
                    }
                } else if wanted & key.bit() == 0 && held & key.bit() != 0 {
                    UnregisterHotKey(null_mut(), id);
                    held &= !key.bit();
                }
            }
        }
        KillTimer(null_mut(), timer);
        // Remaining hotkeys are released with the thread.
    }
}
