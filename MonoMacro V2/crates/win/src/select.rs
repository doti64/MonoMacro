//! Lets the user draw a box on the screen. The screen is only dimmed by a
//! window on top of it; no picture of it is taken.

use crate::{last_error, screen};
use parking_lot::Mutex;
use std::cell::{Cell, RefCell};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, VK_ESCAPE};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Left, top, width and height, in the coordinates of the mouse steps.
pub type Place = (i32, i32, i32, i32);

/// Smaller boxes are taken for an accidental click.
const SMALLEST: i32 = 3;
/// How dark the screen gets, of 255.
const DIMMING: u8 = 140;
const BLACK: u32 = 0;
const WHITE: u32 = 0xff_ffff;
/// Shown as fully transparent.
const CLEAR: u32 = 0xff_00ff;
const BORDER: i32 = 2;
const LABEL: (i32, i32) = (190, 30);
const HINT: &str = "Drag a box. Esc or right-click cancels.";

#[derive(Default)]
struct State {
    start: Option<POINT>,
    end: POINT,
    result: Option<Place>,
}

thread_local! {
    // The window lives on the thread that waits for it.
    static STATE: RefCell<State> = RefCell::new(State::default());
    static CLOSING: Cell<bool> = const { Cell::new(false) };
}

/// Only one window at a time can ask the user for something on the screen.
pub(crate) static ACTIVE: Mutex<()> = Mutex::new(());

/// Waits until the user has drawn a box. `None` if they cancelled.
/// `shown` is called as soon as the screen is dimmed.
pub fn select(shown: impl FnOnce() + Send + 'static) -> Result<Option<Place>, String> {
    let Some(_active) = ACTIVE.try_lock() else { return Err("Something is already being selected on the screen.".into()) };
    // Its own thread, so that no messages of others get in between.
    let thread = std::thread::Builder::new().name("select".into()).spawn(|| run(shown)).map_err(|e| e.to_string())?;
    thread.join().unwrap_or_else(|_| Err("The selection stopped unexpectedly.".into()))
}

/// The part of a box that lies in `image`, counted from the corner of that image.
pub fn inside((x, y, width, height): Place, image: Place) -> Option<Place> {
    let (left, top) = (x.max(image.0), y.max(image.1));
    let (right, bottom) = ((x + width).min(image.0 + image.2), (y + height).min(image.1 + image.3));
    (left < right && top < bottom).then(|| (left - image.0, top - image.1, right - left, bottom - top))
}

/// Minimizes a window without activating another one, which would end the selection.
pub fn step_aside(window: isize) {
    // SAFETY: Windows checks the handle.
    unsafe { ShowWindow(window as HWND, SW_SHOWMINNOACTIVE) };
}

pub(crate) fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn run(shown: impl FnOnce()) -> Result<Option<Place>, String> {
    let (left, top, width, height) = screen::bounds();
    STATE.set(State::default());
    CLOSING.set(false);
    let class = wide("MonoMacroSelect");
    // SAFETY: the names outlive the calls that use them. The window is
    // created, used and destroyed on this thread.
    unsafe {
        let instance = GetModuleHandleW(null());
        let info = WNDCLASSW { lpfnWndProc: Some(on_message), hInstance: instance, hCursor: LoadCursorW(null_mut(), IDC_CROSS), lpszClassName: class.as_ptr(), ..std::mem::zeroed() };
        // Fails if it exists already, which is fine.
        RegisterClassW(&info);
        let style = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
        let window = CreateWindowExW(style, class.as_ptr(), wide("Select on screen").as_ptr(), WS_POPUP, left, top, width, height, null_mut(), null_mut(), instance, null());
        if window.is_null() {
            return Err(format!("The screen cannot be dimmed: {}", last_error()));
        }
        SetLayeredWindowAttributes(window, CLEAR, DIMMING, LWA_ALPHA | LWA_COLORKEY);
        // Dims at once. Changing the active window can take Windows a moment.
        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        UpdateWindow(window);
        // Takes two seconds on a desktop that is not shown, as in the test.
        if !cfg!(test) {
            SetForegroundWindow(window);
        }
        shown();
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            DispatchMessageW(&message);
        }
    }
    Ok(STATE.take().result.map(|(x, y, w, h)| (x + left, y + top, w, h)))
}

/// The box between two pixels, including both.
fn between(a: POINT, b: POINT) -> Place {
    (a.x.min(b.x), a.y.min(b.y), (a.x - b.x).abs() + 1, (a.y - b.y).abs() + 1)
}

fn close(window: HWND) {
    if !CLOSING.replace(true) {
        // SAFETY: called on the window's own thread, once.
        unsafe { DestroyWindow(window) };
    }
}

unsafe extern "system" fn on_message(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let mouse = || POINT { x: lparam as i16 as i32, y: (lparam >> 16) as i16 as i32 };
    // Windows sends messages from within some calls, so STATE is never borrowed during them.
    // SAFETY: all calls are for the window of this message, on its thread.
    unsafe {
        match message {
            WM_LBUTTONDOWN => {
                STATE.with_borrow_mut(|s| (s.start, s.end) = (Some(mouse()), mouse()));
                SetCapture(window);
                InvalidateRect(window, null(), 0);
            }
            WM_MOUSEMOVE => {
                if STATE.with_borrow_mut(|s| s.start.is_some() && { s.end = mouse(); true }) {
                    InvalidateRect(window, null(), 0);
                }
            }
            WM_LBUTTONUP => {
                let drawn = STATE.with_borrow_mut(|s| s.start.take()).map(|start| between(start, mouse()));
                ReleaseCapture();
                match drawn {
                    Some(place) if place.2 >= SMALLEST && place.3 >= SMALLEST => {
                        STATE.with_borrow_mut(|s| s.result = Some(place));
                        close(window);
                    }
                    _ => {
                        InvalidateRect(window, null(), 0);
                    }
                }
            }
            WM_CAPTURECHANGED => {
                STATE.with_borrow_mut(|s| s.start = None);
                InvalidateRect(window, null(), 0);
            }
            WM_KEYDOWN if wparam == VK_ESCAPE as usize => close(window),
            // The up event, so that it does not open a menu below.
            WM_RBUTTONUP | WM_CLOSE | WM_DISPLAYCHANGE => close(window),
            // The user switched to something else.
            WM_ACTIVATE if wparam & 0xffff == WA_INACTIVE as usize => close(window),
            // The size stays that of all monitors.
            WM_DPICHANGED | WM_ERASEBKGND => return 1,
            WM_PAINT => {
                let mut info: PAINTSTRUCT = std::mem::zeroed();
                let dc = BeginPaint(window, &mut info);
                let mut area: RECT = std::mem::zeroed();
                GetClientRect(window, &mut area);
                paint(dc, area.right, area.bottom);
                EndPaint(window, &info);
            }
            WM_DESTROY => PostQuitMessage(0),
            _ => return DefWindowProcW(window, message, wparam, lparam),
        }
    }
    0
}

/// Draws into memory first, so that nothing flickers.
unsafe fn paint(dc: HDC, width: i32, height: i32) {
    let selected = STATE.with_borrow(|s| s.start.map(|start| between(start, s.end)));
    // SAFETY: everything that is created is released at the end.
    unsafe {
        let memory = CreateCompatibleDC(dc);
        let bitmap = CreateCompatibleBitmap(dc, width, height);
        if memory.is_null() || bitmap.is_null() {
            // Without the box, but still dark.
            fill(dc, (0, 0, width, height), BLACK);
        } else {
            let before = SelectObject(memory, bitmap);
            fill(memory, (0, 0, width, height), BLACK);
            if let Some((x, y, w, h)) = selected {
                fill(memory, (x - BORDER, y - BORDER, w + 2 * BORDER, h + 2 * BORDER), WHITE);
                fill(memory, (x, y, w, h), CLEAR);
                // Above the box, or inside if there is no room.
                let label = (x.clamp(0, (width - LABEL.0).max(0)), if y >= LABEL.1 + BORDER { y - LABEL.1 - BORDER } else { y.max(0) }, LABEL.0, LABEL.1);
                write(memory, label, &format!("{w} × {h}"));
            } else {
                let (left, top, ..) = screen::bounds();
                for m in screen::monitors() {
                    let size = (420, 44);
                    write(memory, ((m.left + m.right - size.0) / 2 - left, m.top + 60 - top, size.0, size.1), HINT);
                }
            }
            BitBlt(dc, 0, 0, width, height, memory, 0, 0, SRCCOPY);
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

pub(crate) unsafe fn fill(dc: HDC, (x, y, w, h): Place, color: u32) {
    // SAFETY: the brush is deleted after its only use.
    unsafe {
        let brush = CreateSolidBrush(color);
        FillRect(dc, &RECT { left: x, top: y, right: x + w, bottom: y + h }, brush);
        DeleteObject(brush);
    }
}

/// Black on white, which stays readable at this transparency.
pub(crate) unsafe fn write(dc: HDC, place: Place, text: &str) {
    let mut area = RECT { left: place.0, top: place.1, right: place.0 + place.2, bottom: place.1 + place.3 };
    let (text, face) = (wide(text), wide("Segoe UI"));
    // SAFETY: the font is deselected before it is deleted.
    unsafe {
        fill(dc, place, WHITE);
        // Without smoothing, whose colours would not fit the transparency.
        let font = CreateFontW(-18, 0, 0, 0, 600, 0, 0, 0, DEFAULT_CHARSET as u32, 0, 0, NONANTIALIASED_QUALITY as u32, 0, face.as_ptr());
        let before = SelectObject(dc, font);
        SetBkMode(dc, TRANSPARENT as i32);
        SetTextColor(dc, BLACK);
        DrawTextW(dc, text.as_ptr(), -1, &mut area, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SelectObject(dc, before);
        DeleteObject(font);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use windows_sys::Win32::Foundation::GENERIC_ALL;
    use windows_sys::Win32::System::StationsAndDesktops::{CreateDesktopW, SetThreadDesktop};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentThreadId, GetGuiResources, GR_GDIOBJECTS};

    /// Runs a selection on a desktop of its own that nobody sees, and sends it messages.
    fn with(messages: &[(u32, usize, (i32, i32))]) -> Option<Place> {
        let messages = messages.to_vec();
        std::thread::spawn(move || {
            // SAFETY: the thread has no windows yet; the desktop ends with the process.
            unsafe {
                let desktop = CreateDesktopW(wide("MonoMacroTest").as_ptr(), null(), null(), 0, GENERIC_ALL, null());
                assert!(!desktop.is_null() && SetThreadDesktop(desktop) != 0, "{}", last_error());
            }
            let (ready, wait) = mpsc::channel();
            let shown = move || {
                // SAFETY: only looks for the window of this thread and queues messages for it.
                unsafe {
                    let window = FindWindowW(wide("MonoMacroSelect").as_ptr(), null());
                    assert_eq!(GetWindowThreadProcessId(window, null_mut()), GetCurrentThreadId());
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
    fn counts_from_the_image() {
        assert_eq!(inside((110, 220, 30, 40), (100, 200, 500, 500)), Some((10, 20, 30, 40)));
        assert_eq!(inside((-1900, 5, 10, 10), (-1920, 0, 3840, 1080)), Some((20, 5, 10, 10)));
        assert_eq!(inside((90, 190, 30, 40), (100, 200, 15, 500)), Some((0, 0, 15, 30)));
        assert_eq!(inside((0, 0, 100, 200), (100, 200, 500, 500)), None);
    }

    #[test]
    fn draws_and_cancels() {
        let _alone = ACTIVE.lock();
        let (left, top, ..) = screen::bounds();
        let drag = |a, b| [(WM_LBUTTONDOWN, 1, a), (WM_MOUSEMOVE, 1, (50, 50)), (WM_LBUTTONUP, 0, b)];
        let want = Some((left + 10, top + 20, 101, 51));
        assert_eq!(with(&drag((10, 20), (110, 70))), want);
        // From any corner
        assert_eq!(with(&drag((110, 20), (10, 70))), want);
        assert_eq!(with(&drag((110, 70), (10, 20))), want);
        // A click is no box; the selection goes on.
        assert_eq!(with(&[&drag((5, 5), (6, 6))[..], &drag((10, 20), (110, 70))[..]].concat()), want);
        // Moving without a button is nothing.
        assert_eq!(with(&[(WM_MOUSEMOVE, 0, (9, 9)), (WM_LBUTTONUP, 0, (90, 90)), (WM_KEYDOWN, VK_ESCAPE as usize, (0, 0))]), None);
        assert_eq!(with(&[(WM_LBUTTONDOWN, 1, (10, 10)), (WM_MOUSEMOVE, 1, (60, 60)), (WM_RBUTTONUP, 0, (60, 60))]), None);
        assert_eq!(with(&[(WM_CLOSE, 0, (0, 0))]), None);

        // SAFETY: the handle of the own process is always valid.
        let objects = || unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        let before = objects();
        for _ in 0..20 {
            with(&drag((10, 20), (110, 70)));
        }
        assert!(objects() <= before + 2, "{before} → {}", objects());
    }
}
