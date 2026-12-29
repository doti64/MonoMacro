//! Images without transparency, scaling and invented backgrounds.

use super::learn::Random;
use crate::{Rect, View};
use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::RgbaImage;

#[derive(Clone)]
pub struct Rgb {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

impl Rgb {
    pub fn filled(width: usize, height: usize, color: [u8; 3]) -> Rgb {
        Rgb { width, height, data: color.repeat(width * height) }
    }

    /// Transparent parts become white.
    pub fn from_view(view: &View, area: Rect) -> Rgb {
        let (width, height) = (area.width as usize, area.height as usize);
        let mut data = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            let start = ((area.y as usize + y) * view.width as usize + area.x as usize) * 4;
            for p in view.rgba[start..start + width * 4].chunks_exact(4) {
                data.extend([p[0], p[1], p[2]].map(|c| blend(c, 255, p[3])));
            }
        }
        Rgb { width, height, data }
    }

    fn at(&self, x: usize, y: usize) -> usize {
        (y * self.width + x) * 3
    }

    fn resample(&self, (x, y, w, h): (f64, f64, f64, f64), width: usize, height: usize) -> Rgb {
        let mut out = Image::new(width as u32, height as u32, PixelType::U8x3);
        let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Bilinear)).crop(x, y, w, h);
        let source = ImageRef::new(self.width as u32, self.height as u32, &self.data, PixelType::U8x3).expect("the buffer has the right size");
        Resizer::new().resize(&source, &mut out, &options).expect("the area is inside the image");
        Rgb { width, height, data: out.into_vec() }
    }

    pub fn scaled(&self, width: usize, height: usize) -> Rgb {
        if (width, height) == (self.width, self.height) {
            return self.clone();
        }
        self.resample((0.0, 0.0, self.width as f64, self.height as f64), width, height)
    }

    /// A part of the image, which may go beyond it. The edge pixels are repeated there.
    fn part(&self, left: isize, top: isize, width: usize, height: usize) -> Rgb {
        let mut data = Vec::with_capacity(width * height * 3);
        for y in 0..height as isize {
            let row = (top + y).clamp(0, self.height as isize - 1) as usize;
            for x in 0..width as isize {
                let i = self.at((left + x).clamp(0, self.width as isize - 1) as usize, row);
                data.extend_from_slice(&self.data[i..i + 3]);
            }
        }
        Rgb { width, height, data }
    }

    pub fn padded(&self, left: usize, top: usize, width: usize, height: usize) -> Rgb {
        self.part(-(left as isize), -(top as isize), width, height)
    }

    /// `width` × `height` pixels around a center after scaling by `factor`.
    pub fn around(&self, x: f32, y: f32, factor: f32, width: usize, height: usize) -> Rgb {
        let (w, h) = (width as f64 / f64::from(factor), height as f64 / f64::from(factor));
        let (left, top) = (f64::from(x) - w / 2.0, f64::from(y) - h / 2.0);
        // The filter looks a little beyond the area.
        let margin = (2.0 / f64::from(factor)).ceil() + 1.0;
        let (l, t) = ((left - margin).floor(), (top - margin).floor());
        let part = self.part(l as isize, t as isize, (w + 2.0 * margin).ceil() as usize + 2, (h + 2.0 * margin).ceil() as usize + 2);
        part.resample((left - l, top - t, w, h), width, height)
    }

    /// Other lighting.
    pub fn adjusted(mut self, gain: f32, offset: f32) -> Rgb {
        for c in &mut self.data {
            *c = (f32::from(*c) * gain + offset).round().clamp(0.0, 255.0) as u8;
        }
        self
    }

    /// Draws an image over this one, as far as it fits.
    pub fn paste(&mut self, image: &RgbaImage, left: usize, top: usize) {
        for (x, y, p) in image.enumerate_pixels() {
            let (x, y) = (left + x as usize, top + y as usize);
            if x < self.width && y < self.height {
                let i = self.at(x, y);
                for (to, from) in self.data[i..i + 3].iter_mut().zip(p.0) {
                    *to = blend(from, *to, p.0[3]);
                }
            }
        }
    }

    fn rectangle(&mut self, x: usize, y: usize, width: usize, height: usize, color: [u8; 3]) {
        for row in y..(y + height).min(self.height) {
            for col in x..(x + width).min(self.width) {
                let i = self.at(col, row);
                self.data[i..i + 3].copy_from_slice(&color);
            }
        }
    }

    /// A few strokes, straight or round.
    fn sign(&mut self, x: usize, y: usize, size: usize, color: [u8; 3], random: &mut Random) {
        let thick = 1 + random.below(1 + size / 10);
        let mut dot = |px: f32, py: f32| {
            if px >= 0.0 && py >= 0.0 {
                self.rectangle(x + px as usize, y + py as usize, thick, thick, color);
            }
        };
        let s = size as f32 - 1.0;
        for _ in 0..1 + random.below(4) {
            if random.below(3) == 0 {
                let (radius, start, length) = (s * random.between(0.25, 0.5), random.between(0.0, 6.3), random.between(2.0, 6.3));
                for i in 0..size * 4 {
                    let angle = start + length * i as f32 / (size * 4) as f32;
                    dot(s / 2.0 + radius * angle.cos(), s / 2.0 + radius * angle.sin());
                }
            } else {
                // Mostly along the edges, like letters
                let mut end = || [0.0, s / 2.0, s][random.below(3)];
                let (ax, ay, bx, by) = (end(), end(), end(), end());
                for i in 0..=size * 2 {
                    let t = i as f32 / (size * 2) as f32;
                    dot(ax + (bx - ax) * t, ay + (by - ay) * t);
                }
            }
        }
    }

    /// Stands in for a real background: plain, a gradient, noise, signs, or shapes as in an interface.
    pub fn invented(width: usize, height: usize, random: &mut Random) -> Rgb {
        let color = |random: &mut Random| {
            // Interfaces are mostly grey.
            let base = random.below(256) as f32;
            let tint = if random.below(3) == 0 { 90.0 } else { 12.0 };
            [0; 3].map(|_: u8| (base + random.between(-tint, tint)).clamp(0.0, 255.0) as u8)
        };
        let (a, b) = (color(random), color(random));
        let mut out = Rgb::filled(width, height, a);
        match random.below(8) {
            0 => {}
            1 => {
                for y in 0..height {
                    let t = y as f32 / height as f32;
                    let mix = [0, 1, 2].map(|i| (f32::from(a[i]) * (1.0 - t) + f32::from(b[i]) * t) as u8);
                    out.rectangle(0, y, width, 1, mix);
                }
            }
            2 => {
                // Noise of different coarseness
                let size = 1 + random.below(6);
                for y in (0..height).step_by(size) {
                    for x in (0..width).step_by(size) {
                        let d = random.between(-50.0, 50.0);
                        out.rectangle(x, y, size, size, a.map(|c| (f32::from(c) + d).clamp(0.0, 255.0) as u8));
                    }
                }
            }
            3 | 4 => {
                // Lines of small signs, which resemble text and symbols
                let mut y = 2;
                while y < height {
                    let size = 6 + random.below(16);
                    let mut ink = color(random);
                    let mut x = random.below(30);
                    while x < width {
                        if random.below(8) == 0 {
                            ink = color(random);
                            x += random.below(60);
                        }
                        out.sign(x, y, size, ink, random);
                        x += size + 1 + random.below(5);
                    }
                    y += size + 3 + random.below(14);
                }
            }
            _ => {
                for _ in 0..(width * height / 2500).clamp(4, 400) {
                    let (w, h) = match random.below(4) {
                        0 => (2 + random.below(80), 1 + random.below(3)),
                        1 => (1 + random.below(3), 2 + random.below(40)),
                        2 => (2 + random.below(9), 2 + random.below(9)),
                        _ => (8 + random.below(90), 8 + random.below(40)),
                    };
                    let c = color(random);
                    out.rectangle(random.below(width), random.below(height), w, h, c);
                }
            }
        }
        out
    }
}

fn blend(from: u8, to: u8, alpha: u8) -> u8 {
    ((u32::from(from) * u32::from(alpha) + u32::from(to) * (255 - u32::from(alpha)) + 127) / 255) as u8
}

/// The same colours and small details in another order.
pub fn shuffled(image: &RgbaImage, random: &mut Random) -> RgbaImage {
    let block = (image.width().min(image.height()) / 3).clamp(3, 24);
    let (cols, rows) = (image.width() / block, image.height() / block);
    let mut order: Vec<u32> = (0..cols * rows).collect();
    random.shuffle(&mut order);
    let mut out = image.clone();
    for (to, from) in order.into_iter().enumerate() {
        let to = to as u32;
        for y in 0..block {
            for x in 0..block {
                out.put_pixel(to % cols * block + x, to / cols * block + y, *image.get_pixel(from % cols * block + x, from / cols * block + y));
            }
        }
    }
    out
}
