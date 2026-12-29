//! Opening files and web pages, and the clipboard.

use arboard::{Clipboard, ImageData};
use base64::Engine as _;
use monomacro_core::model::Asset;
use std::borrow::Cow;
use std::path::Path;
use std::ptr::null;
use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Opens a file, folder, program or address like a double click would.
/// May take long; call it on a thread of its own.
pub fn open(target: &str) -> Result<(), String> {
    let file = wide(target);
    // Programs expect to start in their own folder.
    let folder = Path::new(target).parent().filter(|p| p.is_absolute() && p.is_dir()).map(|p| wide(&p.to_string_lossy()));
    // SAFETY: the strings are zero-terminated and outlive the call; COM is
    // released only when it was initialised here.
    unsafe {
        let com = CoInitializeEx(null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
        info.lpFile = file.as_ptr();
        info.lpDirectory = folder.as_ref().map_or(null(), |f| f.as_ptr());
        info.nShow = SW_SHOWNORMAL;
        let result = if ShellExecuteExW(&mut info) != 0 { Ok(()) } else { Err(crate::last_error()) };
        if com >= 0 {
            CoUninitialize();
        }
        result.map_err(|e| format!("Could not open \"{target}\": {e}"))
    }
}

pub enum CopyError {
    /// Another program is using the clipboard; try again.
    Busy,
    Failed(String),
}

impl From<arboard::Error> for CopyError {
    fn from(e: arboard::Error) -> Self {
        match e {
            // Taking over the clipboard also fails with other codes when programs compete for it.
            arboard::Error::ClipboardOccupied | arboard::Error::Unknown { .. } => CopyError::Busy,
            e => CopyError::Failed(e.to_string()),
        }
    }
}

pub fn copy_text(text: &str) -> Result<(), CopyError> {
    Ok(Clipboard::new()?.set_text(text)?)
}

/// Decodes an image asset to RGBA.
pub fn decode_image(asset: &Asset) -> Result<ImageData<'static>, String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(&asset.data).map_err(|e| e.to_string())?;
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| format!("\"{}\" is not a readable image.", asset.name))?.into_rgba8();
    Ok(ImageData { width: image.width() as usize, height: image.height() as usize, bytes: Cow::Owned(image.into_raw()) })
}

pub fn copy_image(image: &ImageData<'static>) -> Result<(), CopyError> {
    Ok(Clipboard::new()?.set_image(ImageData { width: image.width, height: image.height, bytes: Cow::Borrowed(&image.bytes) })?)
}
