//! Turns labelled images into classes.

use super::features::CELL;
use super::learn::{calibrate, normalize, separate, Random, PRIOR};
use super::pixels::{shuffled, Rgb};
use super::{factor, window, Area, Class, Level, Shape, FLOOR, MAX_CELLS, MAX_EXEMPLARS, STEPS};
use crate::dataset::Sample;
use crate::engine::{ClassReport, Report};
use crate::{Dataset, Error, OnProgress, Progress, Rect, Result, Settings, Sizes, View, USUAL_CONFIDENCE};
use image::RgbaImage;
use rayon::prelude::*;
use std::cell::Cell;

/// Rounds of looking for mistakes.
const ROUNDS: usize = 3;
/// Trial trainings that leave out a part of the images.
const FOLDS: usize = 3;
/// Images per round; a random choice if there are more.
const SCENES: usize = 60;
const MAX_NEGATIVES: usize = 3000;
/// Similarity of two pictures of the same object.
const ALIKE: f32 = 0.85;

/// An image in which objects are known.
struct Scene {
    image: Rgb,
    objects: Vec<(usize, Area)>,
    /// Everything else is background.
    surroundings: bool,
    /// Index of the training image; `None` for composed ones.
    sample: Option<usize>,
}

struct Trainer<'a> {
    samples: &'a [Sample],
    shapes: Vec<Shape>,
    progress: OnProgress<'a>,
    done: Cell<f32>,
    total: f32,
    stage: Cell<&'static str>,
}

/// Training image and message.
type Problem = (usize, String);

/// Examples for one class.
struct Examples {
    class: Class,
    objects: Vec<Vec<f32>>,
    others: Vec<Vec<f32>>,
}

pub fn train(data: &Dataset, settings: &Settings, progress: OnProgress) -> Result<(Vec<Class>, Report)> {
    let mut report = Report::default();
    let labels = data.labels();
    let shapes: Vec<Shape> = labels.iter().map(|l| shape(l, data, settings, &mut report.warnings)).collect();
    let samples = &data.samples;
    // Images per class
    let images: Vec<usize> = labels.iter().map(|l| samples.iter().filter(|s| s.objects.iter().any(|o| o.label == *l)).count()).collect();
    let folds = if images.iter().any(|n| *n >= FOLDS) { FOLDS } else { 0 };
    let all: Vec<usize> = (0..samples.len()).collect();

    if !samples.iter().any(|s| s.surroundings) {
        report.warnings.push("There are no images of the background. Without them, similar places are more likely to be mistaken for an object. Add screenshots without the objects.".into());
    }
    for (label, n) in labels.iter().zip(&images).filter(|(_, n)| **n < FOLDS) {
        report.warnings.push(format!("\"{label}\" is only in {n} image(s), so its reliability is unknown. Use at least {FOLDS}, better 10 or more."));
    }

    let rounds = (ROUNDS + 1) as f32;
    let t = Trainer { samples, shapes, progress, done: Cell::new(0.0), total: (folds + 1) as f32 * (rounds + 1.0), stage: Cell::new("Checking with left out images") };
    let mut pools: Vec<Pool> = labels.iter().map(|_| Pool::default()).collect();
    // Spread every class over all parts
    let part: Vec<usize> = {
        let mut seen = vec![0; labels.len()];
        let class = |s: &Sample| s.objects.first().and_then(|o| labels.iter().position(|l| *l == o.label));
        let mut empty = 0;
        samples.iter().map(|s| { let n = class(s).map_or(&mut empty, |c| &mut seen[c]); *n += 1; (*n - 1) % FOLDS }).collect()
    };
    for fold in 0..folds {
        let (test, rest): (Vec<usize>, Vec<usize>) = all.iter().partition(|i| part[**i] == fold);
        let classes = t.fit(&rest, fold as u64 + 1, None)?;
        let scenes = t.scenes(&test, &mut Random(100 + fold as u64))?;
        t.examine(&classes, &scenes, &mut pools, &images)?;
        t.step(1.0)?;
    }
    t.stage.set("Training");
    let mut classes = t.fit(&all, 0, Some(&mut report.warnings))?;
    t.stage.set("Calibrating");
    // Classes with too few images are calibrated on the images they were trained with.
    let few: Vec<usize> = images.iter().map(|n| if *n >= FOLDS { 0 } else { FOLDS }).collect();
    if few.iter().any(|n| *n > 0) {
        let scenes = t.scenes(&all, &mut Random(200))?;
        t.examine(&classes, &scenes, &mut pools, &few)?;
    }
    let mut out = Vec::new();
    for (i, pool) in pools.iter().enumerate() {
        let mut class = classes[i].take().ok_or("A label has no usable images.")?;
        class.calibration = calibrate(&pool.objects, &pool.others);
        let usual = (USUAL_CONFIDENCE / (1.0 - USUAL_CONFIDENCE)).ln();
        let sure = |list: &[(f32, f32)]| list.iter().filter(|(s, m)| class.calibration[0] * s + class.calibration[1] * m + class.calibration[2] >= usual).count() as f32;
        let (right, wrong) = (sure(&pool.objects), sure(&pool.others));
        let checked = images[i] >= FOLDS && pool.total > 0;
        let known = |n: f32, of: f32| (checked && of > 0.0).then(|| n / of);
        let recall = known(right, pool.total as f32);
        if recall.is_some_and(|r| r < 0.7) {
            report.warnings.push(format!("\"{}\" was only found in {:.0}% of the left out images. Add more examples of how it can look.", labels[i], recall.unwrap_or(0.0) * 100.0));
        }
        report.classes.push(ClassReport { label: labels[i].into(), samples: data.count(labels[i]), recall, precision: known(right, right + wrong) });
        out.push(class);
    }
    Ok((out, report))
}

/// Chooses the window and sizes of a class.
fn shape(label: &str, data: &Dataset, settings: &Settings, warnings: &mut Vec<String>) -> Shape {
    let sizes: Vec<(f32, f32)> = data.samples.iter().flat_map(|s| &s.objects).filter(|o| o.label == label).map(|o| (o.area.width as f32, o.area.height as f32)).collect();
    let middle = |f: &dyn Fn(&(f32, f32)) -> f32| {
        let mut list: Vec<f32> = sizes.iter().map(f).collect();
        list.sort_by(f32::total_cmp);
        (list[(list.len() - 1) / 2] * list[list.len() / 2]).sqrt()
    };
    let (area, aspect) = (middle(&|(w, h)| (w * h).sqrt()), middle(&|(w, h)| w / h));
    let (width, height) = (area * aspect.sqrt(), area / aspect.sqrt());
    if sizes.iter().any(|(w, h)| !(0.67..1.5).contains(&(w / h / aspect))) {
        warnings.push(format!("The examples of \"{label}\" have very different proportions. Use separate labels for different shapes."));
    }
    // About ten cells along the longer side, but enough along the shorter one.
    let cell = CELL as f32;
    let shrink = (width.max(height) / (10.0 * cell)).min(width.min(height) / (3.0 * cell)).max(1.0);
    let mut level = (STEPS * shrink.log2()).floor() as i32;
    let cells = |level: i32, side: f32| ((side * factor(level) / cell).round() as usize).max(2);
    while cells(level, width) * cells(level, height) > MAX_CELLS {
        level += 1;
    }
    let steps = |(w, h): &(f32, f32)| (STEPS * ((w * h).sqrt() / area).log2()).round() as i32;
    let range = |more: i32| (sizes.iter().map(steps).min().unwrap_or(0) - more, sizes.iter().map(steps).max().unwrap_or(0) + more);
    let (low, high) = range(if settings.sizes == Sizes::Flexible { STEPS as i32 } else { 0 });
    // Enlarging large screenshots would take too long.
    let low = low.max(-level - STEPS as i32 / 2).min(0);
    Shape { label: label.into(), width, height, level, low, high: high.min(super::MAX_LEVEL - level).max(low), cols: cells(level, width), rows: cells(level, height) }
}

/// Ratings and similarities of a class in images that were not used for training.
#[derive(Default)]
struct Pool {
    objects: Vec<(f32, f32)>,
    others: Vec<(f32, f32)>,
    /// All objects that should have been found.
    total: usize,
}

impl Trainer<'_> {
    fn step(&self, amount: f32) -> Result<()> {
        self.done.set(self.done.get() + amount);
        self.go()
    }

    fn go(&self) -> Result<()> {
        let fraction = (self.done.get() / self.total).clamp(0.0, 0.99);
        if (self.progress)(Progress { fraction, stage: self.stage.get() }) { Ok(()) } else { Err(Error::Cancelled) }
    }

    fn class_of(&self, label: &str) -> usize {
        self.shapes.iter().position(|s| s.label == label).unwrap_or(0)
    }

    fn scene(&self, i: usize) -> Result<Scene> {
        let sample = &self.samples[i];
        let image = sample.decode()?;
        let view = View { width: sample.width, height: sample.height, rgba: image.as_raw() };
        Ok(Scene {
            image: Rgb::from_view(&view, Rect { x: 0, y: 0, width: sample.width, height: sample.height }),
            objects: sample.objects.iter().map(|o| (self.class_of(&o.label), Area::of(o.area))).collect(),
            surroundings: sample.surroundings,
            sample: Some(i),
        })
    }

    /// Part of a real background, or an invented one.
    fn backdrop(&self, real: &[Rgb], width: usize, height: usize, random: &mut Random) -> Rgb {
        if real.is_empty() || random.below(4) == 0 {
            return Rgb::invented(width, height, random);
        }
        let source = &real[random.below(real.len())];
        let room = |all: usize, part: usize| (all.saturating_sub(part) + 1, part as f32 / 2.0);
        let ((nx, hx), (ny, hy)) = (room(source.width, width), room(source.height, height));
        source.around(random.below(nx) as f32 + hx, random.below(ny) as f32 + hy, 1.0, width, height)
    }

    /// The images of `list` without cut out objects. Those are placed on composed images.
    fn scenes(&self, list: &[usize], random: &mut Random) -> Result<Vec<Scene>> {
        let (cutouts, mut real): (Vec<usize>, Vec<usize>) = list.iter().partition(|i| self.samples[**i].cutout);
        random.shuffle(&mut real);
        real.truncate(SCENES);
        let mut out: Vec<Scene> = Vec::new();
        if !cutouts.is_empty() {
            let backdrops = self.backdrops(list)?;
            let count = (cutouts.len() * 2).div_ceil(5).clamp(6, 30);
            let mut queue: Vec<usize> = Vec::new();
            for _ in 0..count {
                let mut pieces = Vec::new();
                for _ in 0..5 {
                    if queue.is_empty() {
                        queue = cutouts.clone();
                        random.shuffle(&mut queue);
                    }
                    let i = queue.pop().unwrap_or(cutouts[0]);
                    let image = self.samples[i].decode()?;
                    // Its parts in another order are not the object.
                    pieces.push((None, shuffled(&image, random)));
                    pieces.push((Some(self.class_of(&self.samples[i].objects[0].label)), image));
                }
                let widest = pieces.iter().map(|(_, p)| p.width()).max().unwrap_or(0) as usize;
                let highest = pieces.iter().map(|(_, p)| p.height()).max().unwrap_or(0) as usize;
                let mut scene = Scene { image: self.backdrop(&backdrops, (widest * 5 / 2).max(640), (highest * 5 / 2).max(480), random), objects: Vec::new(), surroundings: true, sample: None };
                let mut used: Vec<Area> = Vec::new();
                for (class, piece) in pieces.into_iter().rev() {
                    for _ in 0..20 {
                        let (x, y) = (random.below(scene.image.width - piece.width() as usize + 1), random.below(scene.image.height - piece.height() as usize + 1));
                        let area = Area::of(Rect { x: x as u32, y: y as u32, width: piece.width(), height: piece.height() });
                        if used.iter().all(|u| u.intersection(&area) == 0.0) {
                            scene.image.paste(&piece, x, y);
                            used.push(area);
                            scene.objects.extend(class.map(|c| (c, area)));
                            break;
                        }
                    }
                }
                out.push(scene);
                self.go()?;
            }
        }
        for i in real {
            out.push(self.scene(i)?);
            self.go()?;
        }
        Ok(out)
    }

    /// A few images without objects.
    fn backdrops(&self, list: &[usize]) -> Result<Vec<Rgb>> {
        let empty = list.iter().filter(|i| self.samples[**i].surroundings && self.samples[**i].objects.is_empty());
        empty.take(8).map(|i| self.scene(*i).map(|s| s.image)).collect()
    }

    /// Trains all classes that have examples in `list`.
    fn fit(&self, list: &[usize], seed: u64, mut warnings: Option<&mut Vec<String>>) -> Result<Vec<Option<Class>>> {
        let mut random = Random(seed);
        let mut examples = self.objects(list, &mut random)?;
        let scenes = self.scenes(list, &mut random)?;
        let mut told: Vec<(usize, usize)> = Vec::new();
        for round in 0..=ROUNDS {
            let per_scene = (MAX_NEGATIVES / 2 / scenes.len().max(1)).clamp(10, 200);
            for scene in &scenes {
                self.go()?;
                let seed = random.below(usize::MAX) as u64;
                let levels = self.levels(&scene.image, examples.iter().flatten().map(|e| &e.class.shape));
                let new: Vec<(Vec<Vec<f32>>, Vec<Problem>)> = examples
                    .par_iter()
                    .enumerate()
                    .map(|(i, e)| e.as_ref().map(|e| if round == 0 { (some_windows(e, i, scene, &levels, per_scene, &mut Random(seed.wrapping_add(i as u64))), Vec::new()) } else { mistakes(e, i, scene, &levels) }).unwrap_or_default())
                    .collect();
                for (class, (e, (others, problems))) in examples.iter_mut().zip(new).enumerate() {
                    if let Some(e) = e {
                        e.others.extend(others);
                    }
                    for (sample, text) in problems {
                        if let Some(warnings) = warnings.as_deref_mut().filter(|w| w.len() < 20 && !told.contains(&(class, sample))) {
                            told.push((class, sample));
                            warnings.push(text);
                        }
                    }
                }
            }
            let seed = random.below(usize::MAX) as u64;
            let progress = self.progress;
            let (fraction, stage) = ((self.done.get() / self.total).clamp(0.0, 0.99), self.stage.get());
            let go = || progress(Progress { fraction, stage });
            examples.par_iter_mut().enumerate().for_each(|(i, e)| {
                if let Some(e) = e {
                    e.learn(round == 0, &mut Random(seed.wrapping_add(i as u64)), &go);
                }
            });
            self.step(1.0)?;
        }
        Ok(examples.into_iter().map(|e| e.map(|e| e.class)).collect())
    }

    fn levels<'s>(&self, image: &Rgb, shapes: impl Iterator<Item = &'s Shape>) -> Vec<Level> {
        let mut wanted: Vec<i32> = shapes.flat_map(|s| s.levels()).collect();
        wanted.sort_unstable();
        wanted.dedup();
        // Few sizes are enough to learn from; the outer ones look like the inner ones.
        let every = wanted.len().div_ceil(8);
        wanted.into_iter().step_by(every.max(1)).filter_map(|l| Level::new(image, l)).collect()
    }

    /// Variations of every labelled object.
    fn objects(&self, list: &[usize], random: &mut Random) -> Result<Vec<Option<Examples>>> {
        let backdrops = self.backdrops(list)?;
        let count = |c: usize| list.iter().flat_map(|i| &self.samples[*i].objects).filter(|o| o.label == self.shapes[c].label).count();
        let counts: Vec<usize> = (0..self.shapes.len()).map(count).collect();
        let mut plain: Vec<Vec<Vec<f32>>> = vec![Vec::new(); self.shapes.len()];
        let mut varied: Vec<Vec<Vec<f32>>> = vec![Vec::new(); self.shapes.len()];
        for &i in list.iter().filter(|i| !self.samples[**i].objects.is_empty()) {
            self.go()?;
            let sample = &self.samples[i];
            let cutout: Option<RgbaImage> = if sample.cutout { Some(sample.decode()?) } else { None };
            let scene = if sample.cutout { None } else { Some(self.scene(i)?) };
            for object in &sample.objects {
                let c = self.class_of(&object.label);
                let shape = &self.shapes[c];
                let variations = (300 / counts[c].max(1)).clamp(3, 40);
                let jobs: Vec<(Rgb, Area, (f32, f32), f32, (f32, f32), bool)> = (0..variations)
                    .map(|n| {
                        let (image, area) = match (&cutout, &scene) {
                            (Some(piece), _) => {
                                // With another background each time
                                let (w, h) = (piece.width() as usize, piece.height() as usize);
                                let margin = (w.max(h) / 3).max(12);
                                let mut back = self.backdrop(&backdrops, w + 2 * margin, h + 2 * margin, random);
                                back.paste(piece, margin, margin);
                                (back, Area::of(Rect { x: margin as u32, y: margin as u32, width: w as u32, height: h as u32 }))
                            }
                            (_, Some(scene)) => {
                                let a = Area::of(object.area);
                                // Only the neighbourhood, to save copying whole screenshots
                                let (w, h) = ((a.width * 2.0) as usize + 64, (a.height * 2.0) as usize + 64);
                                (scene.image.around(a.x, a.y, 1.0, w, h), Area { x: w as f32 / 2.0, y: h as f32 / 2.0, ..a })
                            }
                            _ => unreachable!("every sample is one or the other"),
                        };
                        // The first ones differ only by their position between the cells.
                        let half = CELL as f32 / 2.0;
                        let is_plain = n < 4;
                        let shift = if is_plain { ([0.0, half][n % 2] - half / 2.0, [0.0, half][n / 2] - half / 2.0) } else { (random.between(-half, half), random.between(-half, half)) };
                        let size = if is_plain { 1.0 } else { 2f32.powf(random.between(-0.6, 0.6) / STEPS) };
                        let light = if is_plain { (1.0, 0.0) } else { (random.between(0.88, 1.12), random.between(-10.0, 10.0)) };
                        (image, area, shift, size, light, is_plain)
                    })
                    .collect();
                let windows: Vec<(Vec<f32>, bool)> = jobs.par_iter().map(|(image, area, shift, size, light, is_plain)| {
                    let level = shape.level_of(area);
                    let f = factor(level);
                    (window(image, shape, level, (area.x + shift.0 / f, area.y + shift.1 / f), *size, *light), *is_plain)
                }).collect();
                for (window, is_plain) in windows {
                    if is_plain {
                        plain[c].push(window.clone());
                    }
                    varied[c].push(window);
                }
            }
        }
        let build = |((shape, plain), objects): ((&Shape, Vec<Vec<f32>>), Vec<Vec<f32>>)| {
            (!objects.is_empty()).then(|| {
                let every = plain.len().div_ceil(MAX_EXEMPLARS);
                let exemplars: Vec<Vec<f32>> = plain.into_iter().step_by(every).collect();
                let class = Class { shape: shape.clone(), bias: 0.0, calibration: PRIOR, exemplar_count: exemplars.len(), weights: Vec::new(), mean: vec![0.0; shape.dimensions()], exemplars };
                Examples { class, objects, others: Vec::new() }
            })
        };
        Ok(self.shapes.iter().zip(plain).zip(varied).map(build).collect())
    }

    /// Compares the results in images with the truth, for classes with at least three images.
    fn examine(&self, classes: &[Option<Class>], scenes: &[Scene], pools: &mut [Pool], images: &[usize]) -> Result<()> {
        for scene in scenes {
            self.go()?;
            let shapes = classes.iter().flatten().map(|c| &c.shape);
            let mut wanted: Vec<i32> = shapes.flat_map(|s| s.levels()).collect();
            wanted.sort_unstable();
            wanted.dedup();
            let levels: Vec<Level> = wanted.into_iter().filter_map(|l| Level::new(&scene.image, l)).collect();
            for (i, class) in classes.iter().enumerate() {
                let Some(class) = class.as_ref().filter(|_| images[i] >= FOLDS) else { continue };
                let truth: Vec<&Area> = scene.objects.iter().filter(|(c, _)| *c == i).map(|(_, a)| a).collect();
                let pool = &mut pools[i];
                pool.total += truth.len();
                let mut found = vec![false; truth.len()];
                let mut wrong = 0;
                for c in class.candidates(&scene.image, &levels, FLOOR, 100) {
                    match truth.iter().position(|t| t.overlap(&c.area) >= 0.5) {
                        Some(n) if !found[n] => {
                            found[n] = true;
                            pool.objects.push((c.score, c.similarity));
                        }
                        Some(_) => {}
                        // Probably an object that is not labelled, see `mistakes`.
                        None if doubtful(scene) && c.similarity > ALIKE => {}
                        None if scene.surroundings && wrong < 10 && !truth.iter().any(|t| t.overlap(&c.area) > 0.2) => {
                            wrong += 1;
                            pool.others.push((c.score, c.similarity));
                        }
                        None => {}
                    }
                }
            }
        }
        Ok(())
    }
}

impl Examples {
    fn learn(&mut self, first: bool, random: &mut Random, go: &dyn Fn() -> bool) {
        let dimensions = self.class.shape.dimensions();
        if self.others.is_empty() {
            // Only possible if no image has surroundings or room for a window.
            self.others.push(vec![0.0; dimensions]);
        }
        if self.others.len() > MAX_NEGATIVES {
            // The ones that are easy to tell apart teach nothing.
            let class = &self.class;
            let rate = |w: &Vec<f32>| if class.weights.is_empty() { 0.0 } else { super::dot(&class.weights, w) };
            let mut rated: Vec<(f32, Vec<f32>)> = std::mem::take(&mut self.others).into_iter().map(|w| (rate(&w), w)).collect();
            rated.sort_by(|a, b| b.0.total_cmp(&a.0));
            rated.truncate(MAX_NEGATIVES);
            self.others = rated.into_iter().map(|(_, w)| w).collect();
        }
        if first {
            let mut mean = vec![0f32; dimensions];
            for other in &self.others {
                mean.iter_mut().zip(other).for_each(|(m, o)| *m += o / self.others.len() as f32);
            }
            for exemplar in &mut self.class.exemplars {
                exemplar.iter_mut().zip(&mean).for_each(|(e, m)| *e -= m);
                normalize(exemplar);
            }
            self.class.mean = mean;
        }
        if let Some((weights, bias)) = separate(&self.objects, &self.others, random, go) {
            (self.class.weights, self.class.bias) = (weights, bias);
        }
    }
}

fn is_other(class: usize, scene: &Scene, area: &Area) -> bool {
    !scene.objects.iter().any(|(c, a)| *c == class && (a.overlap(area) >= 0.3 || a.repeats(area)))
        // Without surroundings, only the other objects are known.
        && (scene.surroundings || scene.objects.iter().any(|(c, a)| *c != class && a.overlap(area) >= 0.5))
}

/// Labels are easily forgotten in images with many objects. Images that were
/// added as background are taken at their word.
fn doubtful(scene: &Scene) -> bool {
    scene.sample.is_some() && !scene.objects.is_empty()
}

fn some_windows(e: &Examples, class: usize, scene: &Scene, levels: &[Level], count: usize, random: &mut Random) -> Vec<Vec<f32>> {
    let shape = &e.class.shape;
    let fitting: Vec<&Level> = levels.iter().filter(|l| shape.levels().contains(&l.level) && l.grid.cols >= shape.cols && l.grid.rows >= shape.rows).collect();
    if fitting.is_empty() {
        return Vec::new();
    }
    let pick = |_| {
        let level = fitting[random.below(fitting.len())];
        let (x, y) = (random.below(level.grid.cols - shape.cols + 1), random.below(level.grid.rows - shape.rows + 1));
        is_other(class, scene, &level.area(shape, x as f32, y as f32)).then(|| level.grid.window(x, y, shape.cols, shape.rows))
    };
    (0..count).filter_map(pick).collect()
}

/// Places that the class mistakes for its object.
fn mistakes(e: &Examples, class: usize, scene: &Scene, levels: &[Level]) -> (Vec<Vec<f32>>, Vec<Problem>) {
    let (mut out, mut problems) = (Vec::new(), Vec::new());
    let shape = &e.class.shape;
    let mut found: Vec<(f32, &Level, usize, usize, Area)> = Vec::new();
    for level in levels.iter().filter(|l| shape.levels().contains(&l.level)) {
        let (ratings, across) = e.class.rate(&level.grid);
        let mut best: Vec<(f32, usize)> = ratings.into_iter().enumerate().filter(|(_, r)| *r > FLOOR).map(|(n, r)| (r, n)).collect();
        best.sort_by(|a, b| b.0.total_cmp(&a.0));
        best.truncate(400);
        for (rating, n) in best {
            let area = level.area(shape, (n % across) as f32, (n / across) as f32);
            if is_other(class, scene, &area) {
                found.push((rating, level, n % across, n / across, area));
            }
        }
    }
    found.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut taken: Vec<Area> = Vec::new();
    for (_, level, x, y, area) in found {
        if taken.len() >= 60 {
            break;
        }
        // Several slightly shifted windows teach little.
        if taken.iter().any(|t| t.overlap(&area) > 0.6) {
            continue;
        }
        taken.push(area);
        let window = level.grid.window(x, y, shape.cols, shape.rows);
        let labelled = scene.objects.iter().any(|(_, a)| a.overlap(&area) >= 0.5);
        if let Some(sample) = scene.sample.filter(|_| !labelled && e.class.similarity(&window) > ALIKE) {
            if problems.is_empty() {
                let (left, top) = ((area.x - area.width / 2.0).max(0.0), (area.y - area.height / 2.0).max(0.0));
                problems.push((sample, format!("Training image {} seems to show \"{}\" where it is not labelled, for example near ({left:.0}, {top:.0}).", sample + 1, shape.label)));
            }
            // Learning that this is nothing would spoil the class.
            if doubtful(scene) {
                continue;
            }
        }
        out.push(window);
    }
    (out, problems)
}
