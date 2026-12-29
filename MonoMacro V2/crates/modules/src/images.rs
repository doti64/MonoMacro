//! Resizing, encoding and decoding images.

use crate::files::{explain, size_text, store};
use crate::guard::{display, Guard, Leaf};
use crate::Cancel;
use image::codecs::{bmp::BmpEncoder, jpeg::JpegEncoder, png::PngEncoder, webp::WebPEncoder};
use image::imageops::{resize as scale, FilterType};
use image::{ExtendedColorType, ImageBuffer, ImageEncoder, Rgba};
use monomacro_core::access::Level;
use monomacro_core::modules::{Format, Reply, Size};
use monomacro_core::picture::{check_size, Picture};
use std::fs::File;
use std::io::BufReader;
use std::sync::Arc;

pub fn resize(picture: &Arc<Picture>, size: Size) -> Result<Arc<Picture>, String> {
    let (w, h) = (f64::from(picture.width), f64::from(picture.height));
    let scaled = |factor: f64| ((w * factor).round().max(1.0) as u32, (h * factor).round().max(1.0) as u32);
    let (width, height) = match size {
        Size::Exact(width, height) => (width, height),
        Size::Percent(percent) => scaled(f64::from(percent) / 100.0),
        Size::Fit(width, height) => scaled((f64::from(width) / w).min(f64::from(height) / h).min(1.0)),
    };
    if (width, height) == (picture.width, picture.height) {
        return Ok(picture.clone());
    }
    check_size(width, height)?;
    let source: ImageBuffer<Rgba<u8>, &[u8]> = ImageBuffer::from_raw(picture.width, picture.height, &picture.rgba[..]).ok_or("The image is incomplete.")?;
    // The filter averages the pixels it merges, so small text stays readable.
    let result = scale(&source, width, height, FilterType::CatmullRom);
    Picture::new(width, height, result.into_raw())
}

pub fn encode(picture: &Picture, format: Format) -> Result<Vec<u8>, String> {
    let (width, height) = (picture.width, picture.height);
    let opaque = picture.rgba.chunks_exact(4).all(|p| p[3] == 255);
    // JPEG and BMP show transparent parts in white.
    let flat = opaque || matches!(format, Format::Jpeg(_) | Format::Bmp);
    let mut rgb = Vec::new();
    if flat {
        rgb.reserve_exact(width as usize * height as usize * 3);
        for p in picture.rgba.chunks_exact(4) {
            let blend = |c: u8| ((u32::from(c) * u32::from(p[3]) + 255 * (255 - u32::from(p[3])) + 127) / 255) as u8;
            rgb.extend_from_slice(&[blend(p[0]), blend(p[1]), blend(p[2])]);
        }
    }
    let (pixels, color) = if flat { (&rgb, ExtendedColorType::Rgb8) } else { (&picture.rgba, ExtendedColorType::Rgba8) };
    let mut out = Vec::new();
    match format {
        Format::Png => PngEncoder::new(&mut out).write_image(pixels, width, height, color),
        Format::Jpeg(quality) => JpegEncoder::new_with_quality(&mut out, quality).write_image(pixels, width, height, color),
        Format::Webp => WebPEncoder::new_lossless(&mut out).write_image(pixels, width, height, color),
        Format::Bmp => BmpEncoder::new(&mut out).write_image(pixels, width, height, color),
    }
    .map_err(|e| format!("The image cannot be stored as {}: {e}.", format.extension()))?;
    Ok(out)
}

pub fn save(picture: &Picture, guard: &Guard, path: &str, format: Format, overwrite: bool, dry: bool, cancel: &Cancel) -> Result<Reply, String> {
    let to = guard.locate(path, if overwrite { Level::Full } else { Level::Write }, Leaf::Entry)?.named;
    if dry {
        return Ok(Reply::new(format!("Dry run: skipped saving the image to {}", display(&to))));
    }
    if !overwrite && to.exists() {
        return Err(format!("{} already exists.", display(&to)));
    }
    let bytes = encode(picture, format)?;
    store(&to, &bytes, overwrite, cancel)?;
    Ok(Reply::new(format!("Saved {} ({}) to {}", picture.size(), size_text(bytes.len() as u64), display(&to))))
}

pub fn load(guard: &Guard, path: &str) -> Result<(Arc<Picture>, String), String> {
    let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
    let file = File::open(&path).map_err(|e| explain("read", &path, &e))?;
    let unreadable = |e: &dyn std::fmt::Display| format!("{} is not a readable image: {e}.", display(&path));
    let open = || -> Result<_, String> {
        image::ImageReader::new(BufReader::new(file.try_clone().map_err(|e| e.to_string())?)).with_guessed_format().map_err(|e| e.to_string())
    };
    // The size comes first, so that a small file cannot ask for a huge amount of memory.
    let (width, height) = open()?.into_dimensions().map_err(|e| unreadable(&e))?;
    check_size(width, height)?;
    std::io::Seek::rewind(&mut &file).map_err(|e| explain("read", &path, &e))?;
    let image = open()?.decode().map_err(|e| unreadable(&e))?.into_rgba8();
    let picture = Picture::new(image.width(), image.height(), image.into_raw())?;
    let message = format!("Opened {} ({})", display(&path), picture.size());
    Ok((picture, message))
}
