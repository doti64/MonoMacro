//! Reading the screen.

use std::ptr::null_mut;
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Left, top, width and height of all monitors together.
pub fn bounds() -> (i32, i32, i32, i32) {
    // SAFETY: no pointers involved.
    let get = |index| unsafe { GetSystemMetrics(index) };
    (get(SM_XVIRTUALSCREEN), get(SM_YVIRTUALSCREEN), get(SM_CXVIRTUALSCREEN).max(1), get(SM_CYVIRTUALSCREEN).max(1))
}

/// False while the lock screen or an administrator prompt covers the desktop.
pub fn desktop_available() -> bool {
    // SAFETY: the handle is closed right away and not used otherwise.
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return false;
        }
        CloseDesktop(desktop);
    }
    true
}

#[derive(Debug, PartialEq)]
pub enum PixelError {
    /// No monitor shows this position.
    Outside,
    /// The desktop cannot be read at the moment.
    Blocked,
}

pub fn pixel(x: i32, y: i32) -> Result<[u8; 3], PixelError> {
    // SAFETY: the device context is released on every path after it was obtained.
    unsafe {
        if !desktop_available() {
            return Err(PixelError::Blocked);
        }
        if MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL).is_null() {
            return Err(PixelError::Outside);
        }
        let dc = GetDC(null_mut());
        if dc.is_null() {
            return Err(PixelError::Blocked);
        }
        let color = GetPixel(dc, x, y);
        ReleaseDC(null_mut(), dc);
        if color == CLR_INVALID {
            return Err(PixelError::Blocked);
        }
        Ok([color as u8, (color >> 8) as u8, (color >> 16) as u8])
    }
}
