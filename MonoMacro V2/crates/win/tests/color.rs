//! Color steps on the real screen. Nothing of it is shown or stored.

use monomacro_core::access::Access;
use monomacro_core::actions::LogLevel;
use monomacro_core::control::Control;
use monomacro_core::debugger::Debugger;
use monomacro_core::engine::{Fault, Host};
use monomacro_core::expr::Value;
use monomacro_core::modules::{Area, Call, Look, Pick, Reply, Shade};
use monomacro_modules::Modules;
use monomacro_win::host::{Output, WindowsHost};
use monomacro_win::screen::{desktop_available, locate, monitors};
use parking_lot::Mutex;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Quiet;
impl Output for Quiet {
    fn node(&mut self, _: &Arc<str>, _: bool) {}
    fn wants_log(&mut self) -> bool {
        true
    }
    fn log(&mut self, _: LogLevel, _: Option<&Arc<str>>, _: String, _: Duration) {}
    fn for_task(&self, _: u64, _: &Arc<str>) -> Self {
        Quiet
    }
}

fn value<'a>(reply: &'a Reply, key: &str) -> &'a Value {
    &reply.values.iter().find(|v| v.0 == key).unwrap().1
}

fn number(reply: &Reply, key: &str) -> f64 {
    value(reply, key).number().unwrap()
}

#[test]
fn colors_of_the_screen() {
    if !desktop_available() || monitors().is_empty() {
        return eprintln!("skipped: no desktop");
    }
    let control = Arc::new(Control::default());
    let modules = Modules::new(&control, Access::default(), Path::new("C:\\none"), Box::new(|_| Err("none".into())), true);
    // A dry run, so that no input can be sent.
    let mut host = WindowsHost::new(control.clone(), Arc::new(Debugger::new(control.clone(), Vec::new(), false, Box::new(|_| {}), Box::new(|| {}))), Quiet, modules, Some(Arc::new(Mutex::new((3, 4)))));
    let id: Arc<str> = "s".into();
    let mut run = |call: Call| host.module(&id, &call, &[]);
    let area = Area::Monitor(1);
    let (left, top, width, height) = locate(area).unwrap();
    let anything = Shade { rgb: [0; 3], limit: 255 };

    // Every color matches, so the whole screen is one spot.
    let reply = run(Call::Color { shade: anything, area, look: Look::Measure }).unwrap();
    assert_eq!((number(&reply, "percent"), number(&reply, "pixels")), (100.0, f64::from(width) * f64::from(height)));
    let reply = run(Call::Color { shade: anything, area, look: Look::Find { pick: Pick::Largest, smallest: 1 } }).unwrap();
    assert_eq!((value(&reply, "found"), number(&reply, "count")), (&Value::Bool(true), 1.0));
    assert_eq!((number(&reply, "pointX"), number(&reply, "pointY")), (f64::from(left + (width - 1) / 2), f64::from(top + (height - 1) / 2)));
    // Regions count from the corner of the screen.
    let region = Area::Region { x: 100, y: 50, width: 11, height: 21 };
    let reply = run(Call::Color { shade: anything, area: region, look: Look::Find { pick: Pick::Nearest, smallest: 1 } }).unwrap();
    assert_eq!(value(&reply, "result").to_text(), r#"[{"x":105,"y":60,"pixels":231,"left":100,"top":50,"width":11,"height":21}]"#);
    // The spot would have to be larger than the region.
    let reply = run(Call::Color { shade: anything, area: region, look: Look::Find { pick: Pick::Random, smallest: 232 } }).unwrap();
    assert_eq!((value(&reply, "found"), number(&reply, "pointX"), value(&reply, "result").to_text().as_ref()), (&Value::Bool(false), 0.0, "[]"));

    for at in [None, Some((5, 5))] {
        let color = value(&run(Call::PixelColor { at }).unwrap(), "result").to_text().into_owned();
        assert!(monomacro_core::condition::parse_hex(&color).is_some() && color.len() == 7);
    }

    let wait = |gone, patience| Call::Color { shade: anything, area: region, look: Look::Wait { gone, smallest: 1, every: Duration::from_millis(20), patience } };
    let reply = run(wait(false, None)).unwrap();
    assert_eq!((reply.failure.is_none(), number(&reply, "pointX")), (true, 105.0));
    let start = Instant::now();
    let reply = run(wait(true, Some(Duration::from_millis(150)))).unwrap();
    assert_eq!(reply.failure.unwrap(), "#000000 did not disappear within 150ms.");
    assert!((140..2000).contains(&start.elapsed().as_millis()), "{:?}", start.elapsed());
    // Stopping ends a wait without a limit.
    let stop = control.clone();
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        stop.stop();
    });
    assert!(matches!(run(wait(true, None)), Err(Fault::Stopped)));
    stopper.join().unwrap();
}

/// Puts a small window of an unusual color into the corner and searches it.
#[test]
#[ignore = "shows a tiny window for a moment"]
fn finds_a_window() {
    use windows_sys::Win32::Graphics::Gdi::{CreateSolidBrush, UpdateWindow};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let class: Vec<u16> = "MonoMacroColorProbe\0".encode_utf16().collect();
    // SAFETY: the window is created, used and destroyed on this thread.
    let window = unsafe {
        let info = WNDCLASSW { lpfnWndProc: Some(DefWindowProcW), hbrBackground: CreateSolidBrush(0x2b_f1_97), lpszClassName: class.as_ptr(), ..std::mem::zeroed() };
        RegisterClassW(&info);
        let window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, class.as_ptr(), std::ptr::null(), WS_POPUP, 10, 20, 9, 7, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
        ShowWindow(window, SW_SHOWNOACTIVATE);
        UpdateWindow(window);
        window
    };
    std::thread::sleep(Duration::from_millis(150));
    let shade = Shade { rgb: [0x97, 0xf1, 0x2b], limit: 0 };
    let start = Instant::now();
    let place = locate(Area::Full).unwrap();
    let picture = monomacro_win::screen::capture(place).ok().unwrap();
    let taken = start.elapsed();
    let found = monomacro_modules::color::find(&picture, shade, 50, Pick::Largest, (0, 0), || 0.0);
    println!("{} × {}: captured in {taken:?}, searched in {:?}", place.2, place.3, start.elapsed() - taken);
    // SAFETY: the window of this thread.
    unsafe { DestroyWindow(window) };
    assert_eq!((found.count, found.spots[0].pixels), (1, 63));
    assert_eq!((place.0 + found.spots[0].x as i32, place.1 + found.spots[0].y as i32), (14, 23));
}
