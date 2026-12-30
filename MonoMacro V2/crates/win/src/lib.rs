//! Everything MonoMacro asks of Windows, through the Win32 API directly.
//!
//! * [`input`] / [`screen`]: mouse, keyboard, cursor and pixels
//! * [`select`]: letting the user draw a box on the screen
//! * [`pick`]: letting the user pick a pixel and its color
//! * [`time`]: precise waits that end at once when a run is stopped
//! * [`hooks`]: listening to input while recording
//! * [`hotkeys`]: global shortcuts
//! * [`shell`]: opening files, the clipboard
//! * [`host`]: the above combined into what the macro engine needs

#![cfg(windows)]

pub mod hooks;
pub mod host;
pub mod hotkeys;
pub mod input;
pub mod pick;
pub mod power;
pub mod screen;
pub mod select;
pub mod shell;
pub mod time;

/// The calling thread's last Win32 error as text.
pub(crate) fn last_error() -> String {
    std::io::Error::last_os_error().to_string()
}
