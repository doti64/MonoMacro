//! Lets the user pick a pixel on the screen, with a magnifier next to the
//! mouse. The screen stays as it is, because a tint would change the colors: an
//! invisible window on top of it catches the click. Only the chosen pixel is kept.

use crate::select::{fill, wide, write, ACTIVE};
use crate::{last_error, screen};
use std::cell::{Cell, RefCell};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// A position in the coordinates of the mouse steps and its color.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Picked {
    pub x: i32,
    pub y: i32,
    pub rgb: [u8; 3],
}

/// Pixels that the magnifier shows in each direction, and how large.
const SIDE: i32 = 15;
const ZOOM: i32 = 12;
const VIEW: i32 = SIDE * ZOOM;
/// Two lines of text below.
const LINE: i32 = 26;
const LENS: (i32, i32) = (VIEW + 4, VIEW + 2 * LINE + 4);
/// Between mouse and magnifier. More than it shows, so it never shows itself.
const GAP: i32 = 28;
/// Milliseconds between two updates.
const REFRESH: u32 = 30;
const BLACK: u32 = 0;
const WHITE: u32 = 0xff_ffff;

#[derive(Default)]
struct State {
    lens: usize,
    at: POINT,
    /// Once something was clicked. `Err` if its color cannot be read.
    result: Option<Result<Picked, String>>,
}

thread_local! {
    // The windows live on the thread that waits for them.
    static STATE: RefCell<State> = RefCell::new(State::default());
    static CLOSING: Cell<bool> = const { Cell::new(false) };
}

/// Waits until the user has clicked a pixel. `None` if they cancelled.
/// `shown` is called as soon as clicks are caught.
pub fn pick(shown: impl FnOnce() + Send + 'static) -> Result<Option<Picked>, String> {
    let Some(_active) = ACTIVE.try_lock() else { return Err("Something is already being selected on the screen.".into()) };
    let thread = std::thread::Builder::new().name("pick".into()).spawn(|| run(shown)).map_err(|e| e.to_string())?;
    thread.join().unwrap_or_else(|_| Err("The selection stopped unexpectedly.".into()))
}

fn run(shown: impl FnOnce()) -> Result<Option<Picked>, String> {
    let (left, top, width, height) = screen::bounds();
    STATE.set(State::default());
    CLOSING.set(false);
    let (catcher, lens) = (wide("MonoMacroPick"), wide("MonoMacroLens"));
    // SAFETY: the names outlive the calls that use them. The windows are
    // created, used and destroyed on this thread; the lens ends with its owner.
    unsafe {
        let instance = GetModuleHandleW(null());
        for (name, handler) in [(&catcher, on_message as unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT), (&lens, on_lens_message)] {
            let info = WNDCLASSW { lpfnWndProc: Some(handler), hInstance: instance, hCursor: LoadCursorW(null_mut(), IDC_CROSS), lpszClassName: name.as_ptr(), ..std::mem::zeroed() };
            // Fails if it exists already, which is fine.
            RegisterClassW(&info);
        }
        let style = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
        let window = CreateWindowExW(style, catcher.as_ptr(), wide("Pick on screen").as_ptr(), WS_POPUP, left, top, width, height, null_mut(), null_mut(), instance, null());
        if window.is_null() {
            return Err(format!("The screen cannot be selected: {}", last_error()));
        }
        // Not fully transparent, or clicks would go through it.
        SetLayeredWindowAttributes(window, 0, 1, LWA_ALPHA);
        // Reading the screen then does not see it. Without this, colors can be off by one.
        SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE);
        let style = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let lens = CreateWindowExW(style, lens.as_ptr(), null(), WS_POPUP, left, top, LENS.0, LENS.1, window, null_mut(), instance, null());
        SetWindowDisplayAffinity(lens, WDA_EXCLUDEFROMCAPTURE);
        STATE.with_borrow_mut(|s| s.lens = lens as usize);
        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        UpdateWindow(window);
        // Takes two seconds on a desktop that is not shown, as in the test.
        if !cfg!(test) {
            SetForegroundWindow(window);
        }
        SetTimer(window, 1, REFRESH, None);
        shown();
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            DispatchMessageW(&message);
        }
    }
    STATE.take().result.transpose()
}

fn close(window: HWND) {
    if !CLOSING.replace(true) {
        // SAFETY: called on the window's own thread, once. Also ends the timer.
        unsafe { DestroyWindow(window) };
    }
}

fn color_at(at: POINT) -> Option<[u8; 3]> {
    // Nobody can see the desktop of the test.
    if cfg!(test) { Some([1, 2, 3]) } else { screen::pixel(at.x, at.y).ok() }
}

/// Where the magnifier fits on the monitor of the mouse, right of and below it if possible.
fn beside(at: POINT, monitor: RECT) -> (i32, i32) {
    let fit = |at: i32, size: i32, end: i32| if at + GAP + size <= end { at + GAP } else { at - GAP - size };
    (fit(at.x, LENS.0, monitor.right), fit(at.y, LENS.1, monitor.bottom))
}

fn follow(at: POINT) {
    let lens = STATE.with_borrow_mut(|s| {
        s.at = at;
        s.lens as HWND
    });
    let monitors = screen::monitors();
    let Some(monitor) = monitors.iter().find(|m| (m.left..m.right).contains(&at.x) && (m.top..m.bottom).contains(&at.y)) else { return };
    let (x, y) = beside(at, *monitor);
    // SAFETY: a window of this thread, or none.
    unsafe {
        SetWindowPos(lens, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        InvalidateRect(lens, null(), 0);
    }
}

unsafe extern "system" fn on_message(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let mouse = || {
        let (left, top, ..) = screen::bounds();
        POINT { x: lparam as i16 as i32 + left, y: (lparam >> 16) as i16 as i32 + top }
    };
    // Windows sends messages from within some calls, so STATE is never borrowed during them.
    // SAFETY: all calls are for the window of this message, on its thread.
    unsafe {
        match message {
            WM_MOUSEMOVE => follow(mouse()),
            WM_TIMER => {
                let mut at = POINT { x: 0, y: 0 };
                if GetCursorPos(&mut at) != 0 {
                    follow(at);
                }
            }
            // The up event, so that it does not reach the window below.
            WM_LBUTTONUP => {
                let at = mouse();
                let picked = color_at(at).map(|rgb| Picked { x: at.x, y: at.y, rgb }).ok_or_else(|| "Windows does not let MonoMacro read this place.".to_owned());
                STATE.with_borrow_mut(|s| s.result = Some(picked));
                close(window);
            }
            WM_KEYDOWN if wparam == VK_ESCAPE as usize => close(window),
            WM_RBUTTONUP | WM_CLOSE | WM_DISPLAYCHANGE => close(window),
            // The user switched to something else.
            WM_ACTIVATE if wparam & 0xffff == WA_INACTIVE as usize => close(window),
            // The size stays that of all monitors.
            WM_DPICHANGED | WM_ERASEBKGND => return 1,
            WM_DESTROY => PostQuitMessage(0),
            _ => return DefWindowProcW(window, message, wparam, lparam),
        }
    }
    0
}

unsafe extern "system" fn on_lens_message(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // SAFETY: all calls are for the window of this message, on its thread.
    unsafe {
        match message {
            // The mouse always belongs to the window below.
            WM_NCHITTEST => return HTTRANSPARENT as LRESULT,
            WM_MOUSEACTIVATE => return MA_NOACTIVATE as LRESULT,
            // Keeps its size on monitors with another scaling.
            WM_DPICHANGED | WM_ERASEBKGND => return 1,
            WM_PAINT => {
                let mut info: PAINTSTRUCT = std::mem::zeroed();
                let dc = BeginPaint(window, &mut info);
                paint(dc);
                EndPaint(window, &info);
                0
            }
            _ => DefWindowProcW(window, message, wparam, lparam),
        }
    }
}

/// Draws into memory first, so that nothing flickers.
unsafe fn paint(dc: HDC) {
    let at = STATE.with_borrow(|s| s.at);
    // SAFETY: everything that is created is released at the end.
    unsafe {
        let memory = CreateCompatibleDC(dc);
        let bitmap = CreateCompatibleBitmap(dc, LENS.0, LENS.1);
        if !memory.is_null() && !bitmap.is_null() {
            let before = SelectObject(memory, bitmap);
            fill(memory, (0, 0, LENS.0, LENS.1), BLACK);
            let desktop = GetDC(null_mut());
            if !desktop.is_null() {
                SetStretchBltMode(memory, COLORONCOLOR);
                StretchBlt(memory, 2, 2, VIEW, VIEW, desktop, at.x - SIDE / 2, at.y - SIDE / 2, SIDE, SIDE, SRCCOPY);
                ReleaseDC(null_mut(), desktop);
            }
            // A frame around the pixel in the middle, visible on every color.
            let (x, y) = (2 + SIDE / 2 * ZOOM, 2 + SIDE / 2 * ZOOM);
            for (grow, color) in [(2, BLACK), (1, WHITE)] {
                let brush = CreateSolidBrush(color);
                FrameRect(memory, &RECT { left: x - grow, top: y - grow, right: x + ZOOM + grow, bottom: y + ZOOM + grow }, brush);
                DeleteObject(brush);
            }
            let rgb = color_at(at);
            let text = rgb.map_or("-".to_owned(), |[r, g, b]| format!("#{r:02X}{g:02X}{b:02X}"));
            write(memory, (2, VIEW + 2, VIEW, LINE), &text);
            write(memory, (2, VIEW + 2 + LINE, VIEW, LINE), &format!("{}, {}", at.x, at.y));
            if let Some([r, g, b]) = rgb {
                fill(memory, (8, VIEW + 6, LINE - 8, LINE - 8), BLACK);
                fill(memory, (9, VIEW + 7, LINE - 10, LINE - 10), u32::from_le_bytes([r, g, b, 0]));
            }
            BitBlt(dc, 0, 0, LENS.0, LENS.1, memory, 0, 0, SRCCOPY);
            SelectObject(memory, before);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use windows_sys::Win32::Foundation::GENERIC_ALL;
    use windows_sys::Win32::System::StationsAndDesktops::{CreateDesktopW, SetThreadDesktop};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS, GR_USEROBJECTS};

    /// Picks on a desktop of its own that nobody sees.
    fn with(messages: &[(u32, usize, (i32, i32))]) -> Option<Picked> {
        let messages = messages.to_vec();
        std::thread::spawn(move || {
            // SAFETY: the thread has no windows yet; the desktop ends with the process.
            unsafe {
                let desktop = CreateDesktopW(wide("MonoMacroTestPick").as_ptr(), null(), null(), 0, GENERIC_ALL, null());
                assert!(!desktop.is_null() && SetThreadDesktop(desktop) != 0, "{}", last_error());
            }
            let (ready, wait) = mpsc::channel();
            let shown = move || {
                // SAFETY: only looks for the window of this thread and queues messages for it.
                unsafe {
                    let window = FindWindowW(wide("MonoMacroPick").as_ptr(), null());
                    for (message, wparam, (x, y)) in messages {
                        PostMessageW(window, message, wparam, ((y << 16) | (x & 0xffff)) as isize);
                    }
                }
                ready.send(()).unwrap();
            };
            let result = run(shown).unwrap();
            wait.recv().unwrap();
            result
        })
        .join()
        .unwrap()
    }

    #[test]
    fn picks_and_cancels() {
        // The other test counts objects of the process, too.
        let _alone = ACTIVE.lock();
        let (left, top, ..) = screen::bounds();
        let click = [(WM_MOUSEMOVE, 0, (30, 40)), (WM_LBUTTONDOWN, 1, (30, 40)), (WM_LBUTTONUP, 0, (31, 42))];
        let want = Some(Picked { x: left + 31, y: top + 42, rgb: [1, 2, 3] });
        assert_eq!(with(&click), want);
        for cancel in [(WM_KEYDOWN, VK_ESCAPE as usize), (WM_RBUTTONUP, 0), (WM_CLOSE, 0)] {
            assert_eq!(with(&[(WM_MOUSEMOVE, 0, (5, 5)), (cancel.0, cancel.1, (5, 5))]), None);
        }
        // SAFETY: the handle of the own process is always valid.
        let objects = || unsafe { (GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS), GetGuiResources(GetCurrentProcess(), GR_USEROBJECTS)) };
        let before = objects();
        for _ in 0..20 {
            assert_eq!(with(&click), want);
        }
        let after = objects();
        assert!(after.0 <= before.0 + 2 && after.1 <= before.1 + 2, "{before:?} → {after:?}");
    }

    #[test]
    #[ignore = "shows a tiny window for a moment"]
    fn own_windows_are_not_read() {
        let class = wide("MonoMacroProbe");
        // SAFETY: the window is created, used and destroyed on this thread.
        unsafe {
            let info = WNDCLASSW { lpfnWndProc: Some(DefWindowProcW), hbrBackground: CreateSolidBrush(0x01_02_fe), lpszClassName: class.as_ptr(), ..std::mem::zeroed() };
            RegisterClassW(&info);
            let window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, class.as_ptr(), null(), WS_POPUP, 0, 0, 8, 8, null_mut(), null_mut(), null_mut(), null());
            let mut seen = Vec::new();
            for affinity in [WDA_NONE, WDA_EXCLUDEFROMCAPTURE] {
                assert!(SetWindowDisplayAffinity(window, affinity) != 0, "{}", last_error());
                ShowWindow(window, SW_SHOWNOACTIVATE);
                UpdateWindow(window);
                std::thread::sleep(std::time::Duration::from_millis(150));
                seen.push(screen::pixel(4, 4) == Ok([0xfe, 0x02, 0x01]));
            }
            DestroyWindow(window);
            assert_eq!(seen, [true, false]);
        }
    }

    /// Set MONOMACRO_LENS to a file name to look at the result.
    #[test]
    #[ignore = "shows a tiny window for a moment"]
    fn magnifier_shows_the_pixels() {
        let class = wide("MonoMacroPattern");
        let (blue, green) = (0xff_20_10, 0x30_c0_20);
        // SAFETY: everything is created, used and released on this thread.
        unsafe {
            let info = WNDCLASSW { lpfnWndProc: Some(DefWindowProcW), hbrBackground: CreateSolidBrush(blue), lpszClassName: class.as_ptr(), ..std::mem::zeroed() };
            RegisterClassW(&info);
            // As large as the view, so that nothing else is in it.
            let window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, class.as_ptr(), null(), WS_POPUP, 0, 0, SIDE, SIDE, null_mut(), null_mut(), null_mut(), null());
            ShowWindow(window, SW_SHOWNOACTIVATE);
            UpdateWindow(window);
            let own = GetDC(window);
            fill(own, (SIDE / 2, SIDE / 2, 1, 1), green);
            fill(own, (0, 0, 3, 2), green);
            GdiFlush();
            ReleaseDC(window, own);
            std::thread::sleep(std::time::Duration::from_millis(200));

            STATE.with_borrow_mut(|s| s.at = POINT { x: SIDE / 2, y: SIDE / 2 });
            let desktop = GetDC(null_mut());
            let memory = CreateCompatibleDC(desktop);
            let bitmap = CreateCompatibleBitmap(desktop, LENS.0, LENS.1);
            let before = SelectObject(memory, bitmap);
            paint(memory);
            DestroyWindow(window);
            let middle = 2 + VIEW / 2;
            let seen = [GetPixel(memory, middle, middle), GetPixel(memory, middle + ZOOM * 2, middle), GetPixel(memory, 3, 3), GetPixel(memory, 2 + 3 * ZOOM, 3)];
            let swatch = GetPixel(memory, 14, VIEW + 14);
            if let Ok(file) = std::env::var("MONOMACRO_LENS") {
                let mut out = format!("P3 {} {} 255\n", LENS.0, LENS.1);
                for y in 0..LENS.1 {
                    for x in 0..LENS.0 {
                        let [r, g, b, _] = GetPixel(memory, x, y).to_le_bytes();
                        out += &format!("{r} {g} {b} ");
                    }
                }
                std::fs::write(file, out).unwrap();
            }
            SelectObject(memory, before);
            DeleteObject(bitmap);
            DeleteDC(memory);
            ReleaseDC(null_mut(), desktop);
            assert_eq!(seen, [green, blue, green, blue]);
            assert_eq!(swatch, 0x03_02_01);
        }
    }

    #[test]
    fn magnifier_stays_on_the_monitor() {
        let monitor = RECT { left: -1920, top: 0, right: 0, bottom: 1080 };
        for (x, y) in [(-1920, 0), (-1, 0), (-1920, 1079), (-1, 1079), (-900, 500)] {
            let (left, top) = beside(POINT { x, y }, monitor);
            assert!(left >= monitor.left && left + LENS.0 <= monitor.right && top >= monitor.top && top + LENS.1 <= monitor.bottom, "{x}, {y}");
            // Never covers what it shows.
            assert!(left > x + SIDE || left + LENS.0 < x - SIDE);
        }
    }
}
