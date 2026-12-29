//! Edges and colours of small cells.

use super::pixels::Rgb;
use rayon::prelude::*;

/// Pixels per side.
pub const CELL: usize = 4;
const DIRECTIONS: usize = 9;
const STRENGTH: usize = DIRECTIONS;
/// Dark, medium, light, then six hues.
const COLORS: usize = DIRECTIONS + 1;
pub const CHANNELS: usize = COLORS + 9;

pub struct Grid {
    pub cols: usize,
    pub rows: usize,
    data: Vec<f32>,
}

impl Grid {
    pub fn row(&self, y: usize) -> &[f32] {
        &self.data[y * self.cols * CHANNELS..(y + 1) * self.cols * CHANNELS]
    }

    pub fn window(&self, x: usize, y: usize, cols: usize, rows: usize) -> Vec<f32> {
        (y..y + rows).flat_map(|r| &self.row(r)[x * CHANNELS..(x + cols) * CHANNELS]).copied().collect()
    }
}

pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    // Eight sums at once, which the compiler turns into vector instructions.
    let mut sums = [0f32; 8];
    let (a8, b8) = (a.chunks_exact(8), b.chunks_exact(8));
    let rest: f32 = a8.remainder().iter().zip(b8.remainder()).map(|(x, y)| x * y).sum();
    for (x, y) in a8.zip(b8) {
        for i in 0..8 {
            sums[i] += x[i] * y[i];
        }
    }
    sums.iter().sum::<f32>() + rest
}

/// `image` has whole cells.
pub fn grid(image: &Rgb) -> Grid {
    let (cols, rows) = (image.width / CELL, image.height / CELL);
    let angles: [(f32, f32); DIRECTIONS] = std::array::from_fn(|i| {
        let (sin, cos) = (std::f32::consts::PI * i as f32 / DIRECTIONS as f32).sin_cos();
        (cos, sin)
    });
    let mut raw = vec![0f32; cols * rows * CHANNELS];
    raw.par_chunks_mut(cols * CHANNELS).enumerate().for_each(|(row, line)| {
        for y in row * CELL..(row + 1) * CELL {
            let (above, below) = (y.saturating_sub(1) * image.width * 3, (y + 1).min(image.height - 1) * image.width * 3);
            let here = y * image.width * 3;
            for x in 0..cols * CELL {
                let cell = &mut line[x / CELL * CHANNELS..(x / CELL + 1) * CHANNELS];
                let (left, right) = (here + x.saturating_sub(1) * 3, here + (x + 1).min(image.width - 1) * 3);
                // The colour with the strongest edge decides.
                let (mut dx, mut dy, mut strongest) = (0f32, 0f32, 0f32);
                for c in 0..3 {
                    let h = f32::from(image.data[right + c]) - f32::from(image.data[left + c]);
                    let v = f32::from(image.data[below + x * 3 + c]) - f32::from(image.data[above + x * 3 + c]);
                    let power = h * h + v * v;
                    if power > strongest {
                        (dx, dy, strongest) = (h, v, power);
                    }
                }
                if strongest > 0.0 {
                    let (mut direction, mut most) = (0, 0f32);
                    for (i, (cos, sin)) in angles.iter().enumerate() {
                        let along = (dx * cos + dy * sin).abs();
                        if along > most {
                            (direction, most) = (i, along);
                        }
                    }
                    cell[direction] += strongest.sqrt() / (CELL * CELL) as f32;
                }
                color(&image.data[here + x * 3..here + x * 3 + 3], &mut cell[COLORS..]);
            }
        }
    });
    let energy: Vec<f32> = raw.chunks_exact(CHANNELS).map(|c| c[..DIRECTIONS].iter().map(|v| v * v).sum()).collect();
    let mut data = raw.clone();
    data.par_chunks_mut(cols * CHANNELS).enumerate().for_each(|(y, line)| {
        for (x, cell) in line.chunks_exact_mut(CHANNELS).enumerate() {
            // Relative to the neighbourhood, so that contrast does not matter much.
            let (mut sum, mut count) = (0f32, 0f32);
            for ny in y.saturating_sub(1)..(y + 2).min(rows) {
                for nx in x.saturating_sub(1)..(x + 2).min(cols) {
                    sum += energy[ny * cols + nx];
                    count += 1.0;
                }
            }
            let scale = 1.0 / ((sum / count).sqrt() + 6.0);
            let strength: f32 = cell[..DIRECTIONS].iter().sum();
            for v in &mut cell[..DIRECTIONS] {
                *v = (*v * scale).min(1.0);
            }
            cell[STRENGTH] = strength / (strength + 30.0);
        }
    });
    Grid { cols, rows, data }
}

/// Shares of the colour in overlapping groups, so that a linear rule can ask for one.
fn color(rgb: &[u8], out: &mut [f32]) {
    const SHARE: f32 = 1.0 / (CELL * CELL) as f32;
    let [r, g, b] = [f32::from(rgb[0]), f32::from(rgb[1]), f32::from(rgb[2])];
    let (max, min) = (r.max(g).max(b), r.min(g).min(b));
    let chroma = max - min;
    let colorful = (chroma / 128.0).min(1.0);
    let light = (r + g + b) / (3.0 * 127.5) - 1.0;
    let grey = (1.0 - colorful) * SHARE;
    out[0] += grey * (-light).max(0.0);
    out[1] += grey * (1.0 - light.abs()).max(0.0);
    out[2] += grey * light.max(0.0);
    if chroma > 0.0 {
        let hue = if max == r { (g - b) / chroma } else if max == g { 2.0 + (b - r) / chroma } else { 4.0 + (r - g) / chroma };
        let hue = if hue < 0.0 { hue + 6.0 } else { hue };
        let (low, part) = (hue.floor(), hue.fract());
        out[3 + low as usize % 6] += (1.0 - part) * colorful * SHARE;
        out[3 + (low as usize + 1) % 6] += part * colorful * SHARE;
    }
}
