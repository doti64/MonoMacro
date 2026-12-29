//! Reading the screen.

use monomacro_core::modules::Area;
use monomacro_core::picture::{check_size, Picture};
use std::ptr::{null, null_mut};
use std::sync::Arc;
use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{GetLastError, LPARAM, POINT, RECT};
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

unsafe extern "system" fn add_monitor(_: HMONITOR, _: HDC, area: *mut RECT, list: LPARAM) -> BOOL {
    // SAFETY: `list` is the vector of `monitors`, which waits for this function.
    unsafe { (*(list as *mut Vec<RECT>)).push(*area) };
    1
}

/// The main monitor, then the others from left to right.
pub fn monitors() -> Vec<RECT> {
    let mut list: Vec<RECT> = Vec::new();
    // SAFETY: the callback only runs during this call.
    unsafe { EnumDisplayMonitors(null_mut(), null(), Some(add_monitor), &mut list as *mut Vec<RECT> as LPARAM) };
    // The main monitor is always at 0, 0.
    list.sort_by_key(|r| ((r.left, r.top) != (0, 0), r.left, r.top));
    list
}

/// Left, top, width and height of an area. `None` if no monitor shows it at the moment.
pub fn locate(area: Area) -> Option<(i32, i32, i32, i32)> {
    match area {
        Area::Full => (!monitors().is_empty()).then(bounds),
        Area::Monitor(number) => monitors().get(number as usize - 1).map(|r| (r.left, r.top, r.right - r.left, r.bottom - r.top)),
        Area::Region { x, y, width, height } => {
            let visible = monitors().iter().any(|r| x < r.right && r.left < x + width && y < r.bottom && r.top < y + height);
            visible.then_some((x, y, width, height))
        }
    }
}

pub enum CaptureError {
    Blocked(u32),
    Failed(String),
}

/// Copies a part of the screen. Places that no monitor shows are black.
pub fn capture((x, y, width, height): (i32, i32, i32, i32)) -> Result<Arc<Picture>, CaptureError> {
    let failed = |message: &str| CaptureError::Failed(message.into());
    let size = (width.max(0) as u32, height.max(0) as u32);
    check_size(size.0, size.1).map_err(CaptureError::Failed)?;
    if !desktop_available() {
        return Err(CaptureError::Blocked(5));
    }
    // SAFETY: everything that is created is released at the end, in reverse
    // order. The pixels are copied while the bitmap still exists.
    unsafe {
        let screen = GetDC(null_mut());
        if screen.is_null() {
            return Err(CaptureError::Blocked(GetLastError()));
        }
        let memory = CreateCompatibleDC(screen);
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // Negative: starts with the top row.
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..std::mem::zeroed()
        };
        let mut bits = null_mut();
        let bitmap = if memory.is_null() { null_mut() } else { CreateDIBSection(screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0) };
        let result = if bitmap.is_null() || bits.is_null() {
            Err(failed("Windows has not enough memory for the image."))
        } else {
            let before = SelectObject(memory, bitmap);
            // Includes windows that are partly transparent.
            let copied = BitBlt(memory, 0, 0, width, height, screen, x, y, SRCCOPY | CAPTUREBLT) != 0;
            let code = GetLastError();
            GdiFlush();
            let result = if copied {
                let mut rgba = std::slice::from_raw_parts(bits as *const u8, size.0 as usize * size.1 as usize * 4).to_vec();
                for p in rgba.chunks_exact_mut(4) {
                    p.swap(0, 2);
                    p[3] = 255;
                }
                Picture::new(size.0, size.1, rgba).map_err(CaptureError::Failed)
            } else {
                Err(CaptureError::Blocked(code))
            };
            SelectObject(memory, before);
            result
        };
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
        ReleaseDC(null_mut(), screen);
        result
    }
}
