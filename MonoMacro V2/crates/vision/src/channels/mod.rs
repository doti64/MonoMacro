//! Detector for objects with a stable look: icons, buttons, sprites, symbols.
//!
//! The image is divided into cells of 4 × 4 pixels. Each cell is described by
//! the directions of its edges and its colours ("channel features", Dollár et al.
//! 2014, and HOG, Dalal and Triggs 2005). A linear support vector machine per label
//! rates every position. It is trained on the objects and on places that it
//! mistook for one ("hard negatives"). What it finds is compared with the
//! training images, and both values together give the confidence.

mod features;
mod learn;
mod pixels;
mod train;

use crate::engine::{Detector, Engine, Report};
use crate::{pool, Dataset, DetectOptions, Detection, Error, KeepGoing, OnProgress, Rect, Result, Settings, View, MAX_LABELS};
use features::{dot, grid, Grid, CELL, CHANNELS};
use pixels::Rgb;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Sizes per doubling.
const STEPS: f32 = 8.0;
/// Largest template.
const MAX_CELLS: usize = 160;
const MAX_LEVEL: i32 = 64;
const MAX_EXEMPLARS: usize = 32;
/// Windows below this are never results.
const FLOOR: f32 = -1.0;
/// Below this (3 %), a better position cannot make it a result.
const HOPELESS: f32 = -3.5;

pub struct Channels;

impl Engine for Channels {
    fn id(&self) -> &'static str {
        "channels"
    }

    fn version(&self) -> u32 {
        1
    }

    fn train(&self, data: &Dataset, settings: &Settings, progress: OnProgress) -> Result<(Box<dyn Detector>, Report)> {
        let (classes, report) = pool().install(|| train::train(data, settings, progress))?;
        Ok((Box::new(Classes(classes)), report))
    }

    fn load(&self, _: u32, bytes: &[u8]) -> Result<Box<dyn Detector>> {
        Ok(Box::new(Classes::load(bytes)?))
    }
}

/// Window of a class and the sizes in which it is searched.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Shape {
    label: String,
    /// Typical size of the objects.
    width: f32,
    height: f32,
    /// The image is shrunk by 2^(-level / STEPS), so that the object fits the template.
    level: i32,
    /// Smallest and largest size, relative to `level`.
    low: i32,
    high: i32,
    cols: usize,
    rows: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Class {
    shape: Shape,
    bias: f32,
    /// Weights of rating, similarity and offset for the confidence.
    calibration: [f32; 3],
    exemplar_count: usize,
    #[serde(skip)]
    weights: Vec<f32>,
    /// Average window that shows something else.
    #[serde(skip)]
    mean: Vec<f32>,
    #[serde(skip)]
    exemplars: Vec<Vec<f32>>,
}

fn factor(level: i32) -> f32 {
    2f32.powf(-level as f32 / STEPS)
}

/// Center and size in pixels of the image.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

impl Area {
    fn of(r: Rect) -> Area {
        let (width, height) = (r.width as f32, r.height as f32);
        Area { x: r.x as f32 + width / 2.0, y: r.y as f32 + height / 2.0, width, height }
    }

    fn intersection(&self, o: &Area) -> f32 {
        let side = |a: f32, aw: f32, b: f32, bw: f32| ((a + aw / 2.0).min(b + bw / 2.0) - (a - aw / 2.0).max(b - bw / 2.0)).max(0.0);
        side(self.x, self.width, o.x, o.width) * side(self.y, self.height, o.y, o.height)
    }

    /// Intersection over union.
    fn overlap(&self, o: &Area) -> f32 {
        let common = self.intersection(o);
        common / (self.width * self.height + o.width * o.height - common).max(1e-6)
    }

    fn repeats(&self, o: &Area) -> bool {
        self.overlap(o) > 0.35 || self.intersection(o) > 0.7 * (self.width * self.height).min(o.width * o.height)
    }
}

#[derive(Clone, Debug)]
struct Candidate {
    area: Area,
    score: f32,
    similarity: f32,
}

/// An image in one size.
struct Level {
    level: i32,
    /// Real scale after rounding to whole pixels.
    scale: (f32, f32),
    grid: Grid,
}

impl Level {
    fn new(image: &Rgb, level: i32) -> Option<Level> {
        let f = factor(level);
        let (w, h) = ((image.width as f32 * f).round() as usize, (image.height as f32 * f).round() as usize);
        if w < CELL || h < CELL {
            return None;
        }
        let small = image.scaled(w, h);
        // One more cell around the image, for objects at its edge.
        let padded = small.padded(CELL, CELL, (w + 2 * CELL).next_multiple_of(CELL), (h + 2 * CELL).next_multiple_of(CELL));
        Some(Level { level, scale: (w as f32 / image.width as f32, h as f32 / image.height as f32), grid: grid(&padded) })
    }

    /// The object in the window at a cell.
    fn area(&self, shape: &Shape, col: f32, row: f32) -> Area {
        let size = 2f32.powf((self.level - shape.level) as f32 / STEPS);
        let center = |cell: f32, cells: usize, scale: f32| ((cell + cells as f32 / 2.0 - 1.0) * CELL as f32) / scale;
        Area { x: center(col, shape.cols, self.scale.0), y: center(row, shape.rows, self.scale.1), width: shape.width * size, height: shape.height * size }
    }
}

/// An object in the way the grid sees it, wherever it is.
fn window(image: &Rgb, shape: &Shape, level: i32, center: (f32, f32), size: f32, light: (f32, f32)) -> Vec<f32> {
    let (w, h) = ((shape.cols + 2) * CELL, (shape.rows + 2) * CELL);
    let patch = image.around(center.0, center.1, factor(level) * size, w, h).adjusted(light.0, light.1);
    grid(&patch).window(1, 1, shape.cols, shape.rows)
}

impl Shape {
    /// The level at which an object of this size fits the template best.
    fn level_of(&self, area: &Area) -> i32 {
        let steps = (STEPS * ((area.width * area.height) / (self.width * self.height)).sqrt().log2()).round() as i32;
        self.level + steps.clamp(self.low, self.high)
    }

    fn levels(&self) -> std::ops::RangeInclusive<i32> {
        self.level + self.low..=self.level + self.high
    }

    fn dimensions(&self) -> usize {
        self.cols * self.rows * CHANNELS
    }
}

impl Class {
    fn similarity(&self, window: &[f32]) -> f32 {
        let mut centered: Vec<f32> = window.iter().zip(&self.mean).map(|(a, b)| a - b).collect();
        learn::normalize(&mut centered);
        self.exemplars.iter().map(|e| dot(e, &centered)).fold(-1.0, f32::max)
    }

    fn logit(&self, c: &Candidate) -> f32 {
        let [a, b, offset] = self.calibration;
        a * c.score + b * c.similarity + offset
    }

    fn confidence(&self, c: &Candidate) -> f32 {
        1.0 / (1.0 + (-self.logit(c)).exp())
    }

    /// Ratings of all windows, row by row, with the number of columns.
    fn rate(&self, grid: &Grid) -> (Vec<f32>, usize) {
        let s = &self.shape;
        if grid.cols < s.cols || grid.rows < s.rows {
            return (Vec::new(), 0);
        }
        let (across, down) = (grid.cols - s.cols + 1, grid.rows - s.rows + 1);
        let stride = s.cols * CHANNELS;
        let mut out = vec![self.bias; across * down];
        out.par_chunks_mut(across).enumerate().for_each(|(y, line)| {
            for (r, weights) in self.weights.chunks_exact(stride).enumerate() {
                let cells = grid.row(y + r);
                for (x, sum) in line.iter_mut().enumerate() {
                    *sum += dot(weights, &cells[x * CHANNELS..x * CHANNELS + stride]);
                }
            }
        });
        (out, across)
    }

    /// Possible objects, best first and without repetitions. The grid finds them
    /// roughly; then the best position around them is rated exactly.
    fn candidates(&self, image: &Rgb, levels: &[Level], floor: f32, limit: usize) -> Vec<Candidate> {
        let mut peaks: Vec<(f32, usize, usize, usize, Area)> = Vec::new();
        for (i, level) in levels.iter().enumerate().filter(|(_, l)| self.shape.levels().contains(&l.level)) {
            let (ratings, across) = self.rate(&level.grid);
            if across == 0 {
                continue;
            }
            let down = ratings.len() / across;
            let at = |x: isize, y: isize| if x < 0 || y < 0 || x >= across as isize || y >= down as isize { f32::NEG_INFINITY } else { ratings[y as usize * across + x as usize] };
            // The best position is usually between two cells.
            let between = |before: f32, here: f32, after: f32| {
                let curve = before + after - 2.0 * here;
                if curve.is_finite() && curve < -1e-6 { (0.5 * (before - after) / curve).clamp(-0.5, 0.5) } else { 0.0 }
            };
            for (n, &score) in ratings.iter().enumerate().filter(|(_, s)| **s > floor) {
                let (x, y) = ((n % across) as isize, (n / across) as isize);
                let best = (-1..=1).all(|dy| (-1..=1).all(|dx| at(x + dx, y + dy) <= score));
                if best {
                    let (dx, dy) = (between(at(x - 1, y), score, at(x + 1, y)), between(at(x, y - 1), score, at(x, y + 1)));
                    peaks.push((score, i, x as usize, y as usize, level.area(&self.shape, x as f32 + dx, y as f32 + dy)));
                }
            }
        }
        peaks.sort_by(|a, b| b.0.total_cmp(&a.0));
        peaks.truncate(2 * limit);
        let mut found: Vec<Candidate> = peaks
            .par_iter()
            .map(|&(score, level, x, y, area)| {
                let on_grid = Candidate { area, score, similarity: self.similarity(&levels[level].grid.window(x, y, self.shape.cols, self.shape.rows)) };
                if self.logit(&on_grid) < HOPELESS {
                    return on_grid;
                }
                let step = 1.0 / factor(levels[level].level);
                let around = [(0.0, 0.0), (step, 0.0), (-step, 0.0), (0.0, step), (0.0, -step)].map(|(dx, dy)| {
                    let area = Area { x: area.x + dx, y: area.y + dy, ..area };
                    let window = window(image, &self.shape, levels[level].level, (area.x, area.y), 1.0, (1.0, 0.0));
                    Candidate { area, score: dot(&self.weights, &window) + self.bias, similarity: self.similarity(&window) }
                });
                around.into_iter().fold(on_grid, |best, c| if self.logit(&c) > self.logit(&best) { c } else { best })
            })
            .collect();
        found.sort_by(|a, b| self.logit(b).total_cmp(&self.logit(a)));
        let mut out: Vec<Candidate> = Vec::new();
        for c in found {
            if out.len() < limit && !out.iter().any(|o| o.area.repeats(&c.area)) {
                out.push(c);
            }
        }
        out
    }
}

struct Classes(Vec<Class>);

impl Detector for Classes {
    fn labels(&self) -> Vec<&str> {
        self.0.iter().map(|c| c.shape.label.as_str()).collect()
    }

    fn detect(&self, image: View, options: &DetectOptions, go: KeepGoing) -> Result<Vec<Detection>> {
        pool().install(|| {
            let region = options.region.unwrap_or(Rect { x: 0, y: 0, width: image.width, height: image.height });
            let rgb = Rgb::from_view(&image, region);
            let classes: Vec<&Class> = self.0.iter().filter(|c| options.labels.is_empty() || options.labels.contains(&c.shape.label)).collect();
            let mut wanted: Vec<i32> = classes.iter().flat_map(|c| c.shape.levels()).collect();
            wanted.sort_unstable();
            wanted.dedup();
            let mut found: Vec<Vec<(f32, Area)>> = vec![Vec::new(); classes.len()];
            // One size at a time, so that memory does not grow with their number.
            for level in wanted {
                if !go() {
                    return Err(Error::Cancelled);
                }
                let Some(level) = Level::new(&rgb, level).map(|l| [l]) else { continue };
                for (class, found) in classes.iter().zip(&mut found) {
                    let candidates = class.candidates(&rgb, &level, FLOOR, options.limit.clamp(100, 2000));
                    found.extend(candidates.iter().map(|c| (class.confidence(c), c.area)).filter(|(p, _)| *p >= options.min_confidence));
                }
            }
            let mut all: Vec<(f32, Area, usize)> = found.into_iter().enumerate().flat_map(|(i, list)| list.into_iter().map(move |(p, a)| (p, a, i))).collect();
            all.sort_by(|a, b| b.0.total_cmp(&a.0));
            let mut out: Vec<(f32, Area, usize)> = Vec::new();
            for next in all {
                // The same place can only be one thing.
                if out.len() < options.limit && !out.iter().any(|o| if o.2 == next.2 { o.1.repeats(&next.1) } else { o.1.overlap(&next.1) > 0.6 }) {
                    out.push(next);
                }
            }
            Ok(out.into_iter().map(|(confidence, a, i)| detection(&classes[i].shape.label, confidence, a, region)).collect())
        })
    }

    fn save(&self) -> Vec<u8> {
        let header = serde_json::to_vec(&self.0).unwrap_or_default();
        let mut out = (header.len() as u32).to_le_bytes().to_vec();
        out.extend(header);
        for c in &self.0 {
            for value in c.weights.iter().chain(&c.mean).chain(c.exemplars.iter().flatten()) {
                out.extend(value.to_le_bytes());
            }
        }
        out
    }
}

/// Whole pixels inside of the searched region.
fn detection(label: &str, confidence: f32, a: Area, region: Rect) -> Detection {
    let side = |center: f32, size: f32, limit: u32| {
        let start = (center - size / 2.0).round().clamp(0.0, limit as f32 - 1.0);
        let end = (center + size / 2.0).round().clamp(start + 1.0, limit as f32);
        (start as u32, (end - start) as u32)
    };
    let ((x, width), (y, height)) = (side(a.x, a.width, region.width), side(a.y, a.height, region.height));
    Detection { label: label.into(), confidence, x: region.x + x, y: region.y + y, width, height }
}

impl Classes {
    fn load(bytes: &[u8]) -> Result<Classes> {
        let damaged = || Error::from("The trained data of this model is damaged.");
        let (length, rest) = bytes.split_at_checked(4).ok_or_else(damaged)?;
        let length = u32::from_le_bytes([length[0], length[1], length[2], length[3]]) as usize;
        let (header, mut rest) = rest.split_at_checked(length).ok_or_else(damaged)?;
        let mut classes: Vec<Class> = serde_json::from_slice(header).map_err(|_| damaged())?;
        if classes.is_empty() || classes.len() > MAX_LABELS {
            return Err(damaged());
        }
        for c in &mut classes {
            let s = &c.shape;
            let size = |n: f32| (1.0..=65536.0).contains(&n);
            let levels = [s.level, s.low, s.high].iter().all(|l| l.abs() <= MAX_LEVEL) && s.low <= s.high && *s.levels().start() >= -(STEPS as i32);
            let cells = (1..=MAX_CELLS).contains(&s.cols) && (1..=MAX_CELLS).contains(&s.rows) && s.cols * s.rows <= MAX_CELLS;
            if !size(s.width) || !size(s.height) || !levels || !cells || !(1..=MAX_EXEMPLARS).contains(&c.exemplar_count) {
                return Err(damaged());
            }
            let n = s.dimensions();
            let mut take = |count: usize| -> Result<Vec<f32>> {
                let (part, after) = rest.split_at_checked(count * 4).ok_or_else(damaged)?;
                rest = after;
                Ok(part.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect())
            };
            c.weights = take(n)?;
            c.mean = take(n)?;
            c.exemplars = (0..c.exemplar_count).map(|_| take(n)).collect::<Result<_>>()?;
            let mut values = c.weights.iter().chain(&c.mean).chain(c.exemplars.iter().flatten()).chain(&c.calibration).chain([&c.bias]);
            if !values.all(|v| v.is_finite() && v.abs() < 1e6) {
                return Err(damaged());
            }
        }
        if !rest.is_empty() {
            return Err(damaged());
        }
        Ok(Classes(classes))
    }
}
