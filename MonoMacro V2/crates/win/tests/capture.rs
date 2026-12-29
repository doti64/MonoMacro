//! Reads the screen, but neither shows nor stores what is on it.

use monomacro_core::modules::Area;
use monomacro_win::screen::{bounds, capture, desktop_available, locate, monitors, CaptureError};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS};

fn objects() -> u32 {
    // SAFETY: the handle of the own process is always valid.
    unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) }
}

#[test]
fn areas_and_sizes() {
    if !desktop_available() || monitors().is_empty() {
        return eprintln!("skipped: no desktop");
    }
    let (left, top, width, height) = bounds();
    assert_eq!(locate(Area::Full), Some((left, top, width, height)));
    let main = locate(Area::Monitor(1)).unwrap();
    assert_eq!((main.0, main.1), (0, 0));
    assert_eq!(locate(Area::Monitor(monitors().len() as u32 + 1)), None);
    assert_eq!(locate(Area::Region { x: left - 500, y: top, width: 500, height: 10 }), None);
    assert_eq!(locate(Area::Region { x: -5, y: -6, width: 10, height: 11 }), Some((-5, -6, 10, 11)));

    let get = |place| match capture(place) {
        Ok(picture) => picture,
        Err(CaptureError::Blocked(code)) => panic!("blocked: {code}"),
        Err(CaptureError::Failed(e)) => panic!("{e}"),
    };
    let all = get((left, top, width, height));
    assert_eq!((all.width, all.height), (width as u32, height as u32));
    assert!(all.rgba.chunks_exact(4).all(|p| p[3] == 255));
    assert!(all.rgba.chunks_exact(4).any(|p| p[..3] != [0, 0, 0]), "completely black");
    // Beyond the edge it is black.
    let edge = get((left - 3, top, 5, 2));
    assert_eq!(edge.rgba[..12], [0, 0, 0, 255].repeat(3));
    assert!(matches!(capture((0, 0, 100_000, 100_000)), Err(CaptureError::Failed(_))));

    let before = objects();
    for i in 0..200 {
        get((i, i, 64, 48));
    }
    assert!(objects() <= before, "{before} → {}", objects());
}
