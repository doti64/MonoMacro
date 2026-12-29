//! Images that macros pass from step to step.

use std::sync::Arc;

/// Largest image that a macro can hold, about 256 MB.
pub const MAX_PIXELS: u64 = 64 * 1024 * 1024;

#[derive(PartialEq, Eq)]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    /// Red, green, blue and alpha of each pixel, row by row from the top.
    pub rgba: Vec<u8>,
}

/// `None` is the empty image that variables start with.
pub type Image = Option<Arc<Picture>>;

impl Picture {
    pub fn new(width: u32, height: u32, rgba: Vec<u8>) -> Result<Arc<Picture>, String> {
        check_size(width, height)?;
        if rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
            return Err("The image is incomplete.".into());
        }
        Ok(Arc::new(Picture { width, height, rgba }))
    }

    pub fn size(&self) -> String {
        format!("{} × {}", self.width, self.height)
    }
}

/// Without the pixels.
impl std::fmt::Debug for Picture {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "Picture({})", self.size())
    }
}

pub fn check_size(width: u32, height: u32) -> Result<(), String> {
    match u64::from(width) * u64::from(height) {
        0 => Err("The image would be empty.".into()),
        n if n > MAX_PIXELS => Err(format!("An image of {width} × {height} pixels is too large.")),
        _ => Ok(()),
    }
}
