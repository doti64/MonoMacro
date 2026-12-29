//! Synthetic input through `SendInput`.

use monomacro_core::actions::Button;
use monomacro_core::keys::Key;
use windows_sys::Win32::Foundation::{GetLastError, POINT};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

/// Windows did not accept the input. Happens while the lock screen or an
/// administrator prompt is shown. Holds the Win32 error code.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Blocked(pub u32);

const VK_PAUSE_KEY: u16 = 0x13;
const VK_PRINT_SCREEN: u16 = 0x2c;

fn send(inputs: &[INPUT]) -> Result<(), Blocked> {
    // SAFETY: the pointer and length describe `inputs`, the size is that of its elements.
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        // SAFETY: always safe to call.
        Err(Blocked(unsafe { GetLastError() }))
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    let mi = MOUSEINPUT { dx, dy, mouseData: data as _, dwFlags: flags, time: 0, dwExtraInfo: 0 };
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi } }
}

fn keyboard(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    let ki = KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 };
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki } }
}

/// Moves the cursor to a screen position (physical pixels, all monitors).
pub fn move_to(x: i32, y: i32) -> Result<(), Blocked> {
    let (left, top, width, height) = crate::screen::bounds();
    // Windows turns 0..65536 into pixels, rounding down. Aim for the middle of the pixel.
    let scale = |pos: i32, start: i32, size: i32| {
        let offset = (i64::from(pos) - i64::from(start)).clamp(0, i64::from(size) - 1);
        ((offset * 2 + 1) * 65536 / (i64::from(size) * 2)) as i32
    };
    let flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    send(&[mouse(flags, scale(x, left, width), scale(y, top, height), 0)])
}

pub fn button(button: Button, down: bool) -> Result<(), Blocked> {
    let flags = match (button, down) {
        (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
        (Button::Left, false) => MOUSEEVENTF_LEFTUP,
        (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
        (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
        (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
        (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
    };
    send(&[mouse(flags, 0, 0, 0)])
}

pub fn wheel(delta: i32) -> Result<(), Blocked> {
    send(&[mouse(MOUSEEVENTF_WHEEL, 0, 0, delta)])
}

fn key_input(key: Key, down: bool) -> INPUT {
    let up = if down { 0 } else { KEYEVENTF_KEYUP };
    // Games often read scan codes, so those are sent whenever the key has one.
    // SAFETY: no pointers involved.
    let scan = match key.vk {
        VK_PRINT_SCREEN => 0x37,
        // These share a scan code; only the key code tells them apart.
        VK_PAUSE_KEY | VK_NUMLOCK => 0,
        vk => (unsafe { MapVirtualKeyW(u32::from(vk), MAPVK_VK_TO_VSC) } & 0xff) as u16,
    };
    let extended = if key.extended || key.vk == VK_PRINT_SCREEN { KEYEVENTF_EXTENDEDKEY } else { 0 };
    if scan == 0 {
        keyboard(key.vk, 0, extended | up)
    } else {
        keyboard(0, scan, KEYEVENTF_SCANCODE | extended | up)
    }
}

pub fn key(key: Key, down: bool) -> Result<(), Blocked> {
    send(&[key_input(key, down)])
}

/// Types one character independently of the keyboard layout.
pub fn character(c: char) -> Result<(), Blocked> {
    let special = match c {
        '\r' => return Ok(()),
        '\n' => Some(0x0d),
        '\t' => Some(0x09),
        _ => None,
    };
    if let Some(vk) = special {
        let key = Key { vk, extended: false };
        return send(&[key_input(key, true), key_input(key, false)]);
    }
    let mut units = [0u16; 2];
    let inputs: Vec<INPUT> = c
        .encode_utf16(&mut units)
        .iter()
        .flat_map(|unit| [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP].map(|flags| keyboard(0, *unit, flags)))
        .collect();
    send(&inputs)
}

pub fn cursor() -> Result<(i32, i32), Blocked> {
    let mut p = POINT { x: 0, y: 0 };
    // SAFETY: `p` is valid for writing.
    if unsafe { GetCursorPos(&mut p) } != 0 {
        Ok((p.x, p.y))
    } else {
        // SAFETY: always safe to call.
        Err(Blocked(unsafe { GetLastError() }))
    }
}
