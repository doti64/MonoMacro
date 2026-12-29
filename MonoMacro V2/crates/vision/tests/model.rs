//! Training, detection, limits and model files, with drawn images.

use monomacro_vision::{DetectOptions, Detection, Error, Model, Rect, Settings, Sizes, View, MAX_LABELS};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

struct Canvas {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

type Color = [u8; 3];
const YELLOW: Color = [240, 200, 40];
const BLUE: Color = [60, 110, 230];

/// Different backgrounds for different seeds.
fn noise(seed: u32, x: u32, y: u32) -> u32 {
    let n = (x / 16).wrapping_mul(374_761_393).wrapping_add((y / 16).wrapping_mul(668_265_263)).wrapping_add(seed.wrapping_mul(2_246_822_519));
    (n ^ (n >> 13)).wrapping_mul(1_274_126_177) >> 16 & 0xff
}

impl Canvas {
    fn new(width: u32, height: u32, seed: u32) -> Canvas {
        let mut c = Canvas { width, height, rgba: vec![255; (width * height * 4) as usize] };
        for y in 0..height {
            for x in 0..width {
                let n = (noise(seed, x, y) / 5 + 40) as u8;
                c.dot(x, y, [n, n + 6, n + 12]);
            }
        }
        c
    }

    fn dot(&mut self, x: u32, y: u32, color: Color) {
        if x < self.width && y < self.height {
            let i = ((y * self.width + x) * 4) as usize;
            self.rgba[i..i + 3].copy_from_slice(&color);
        }
    }

    /// A ring with a cross in it, or a triangle.
    fn draw(&mut self, what: &str, left: u32, top: u32, size: u32) -> Rect {
        for y in 0..size {
            for x in 0..size {
                let (u, v) = ((x as f32 + 0.5) / size as f32 * 2.0 - 1.0, (y as f32 + 0.5) / size as f32 * 2.0 - 1.0);
                let r = (u * u + v * v).sqrt();
                match what {
                    "coin" if r < 0.95 && (r > 0.7 || u.abs() < 0.15 || v.abs() < 0.15) => self.dot(left + x, top + y, YELLOW),
                    "coin" if r < 0.95 => self.dot(left + x, top + y, [120, 80, 20]),
                    "gem" if v > -0.9 && u.abs() < (v + 0.9) / 1.9 => self.dot(left + x, top + y, if u < 0.0 { BLUE } else { [150, 190, 250] }),
                    _ => {}
                }
            }
        }
        Rect { x: left, y: top, width: size, height: size }
    }

    fn view(&self) -> View<'_> {
        View::new(self.width, self.height, &self.rgba).unwrap()
    }
}

/// Two labels in `images` pictures.
fn untrained(images: u32, sizes: Sizes) -> Model {
    let mut model = Model::new(Settings { sizes });
    for i in 0..images {
        let mut c = Canvas::new(400, 300, i);
        let (coin, gem) = (c.draw("coin", 30 + i * 37, 40 + i * 21, 32), c.draw("gem", 300 - i * 41, 200 - i * 13, 40));
        assert!(model.add_object(c.view(), "coin", Some(coin), true).unwrap());
        assert!(model.add_object(c.view(), "gem", Some(gem), true).unwrap());
    }
    model
}

fn trained(images: u32, sizes: Sizes) -> Model {
    let mut model = untrained(images, sizes);
    model.train(&|_| true).unwrap();
    model
}

fn find(model: &Model, image: View, options: &DetectOptions) -> Vec<Detection> {
    model.detect(image, options, &|| true).unwrap()
}

#[track_caller]
fn expect(found: &[Detection], want: &[(&str, Rect)]) {
    assert_eq!(found.len(), want.len(), "{found:?}");
    for (label, r) in want {
        let near = |a: u32, b: u32| a.abs_diff(b) <= 4;
        assert!(found.iter().any(|f| f.label == *label && near(f.x, r.x) && near(f.y, r.y) && near(f.width, r.width) && near(f.height, r.height)), "{label} {r:?}: {found:?}");
    }
}

#[track_caller]
fn fails<T>(result: Result<T, Error>, text: &str) {
    match result {
        Err(Error::Failed(e)) => assert!(e.contains(text), "{e}"),
        Err(Error::Cancelled) => panic!("cancelled"),
        Ok(_) => panic!("worked instead of: {text}"),
    }
}

#[test]
fn finds_several_labels_and_reports() {
    let mut model = untrained(4, Sizes::Same);
    assert!(model.info().needs_training && !model.info().trained);
    let steps = Mutex::new(Vec::new());
    let report = model.train(&|p| { steps.lock().unwrap().push(p.fraction); true }).unwrap();
    let steps = steps.into_inner().unwrap();
    assert!(steps.windows(2).all(|w| w[0] <= w[1]) && steps[0] < 0.1 && *steps.last().unwrap() > 0.85 && steps.iter().all(|s| (0.0..1.0).contains(s)), "{steps:?}");
    assert_eq!(report.classes.iter().map(|c| (&*c.label, c.samples)).collect::<Vec<_>>(), [("coin", 4), ("gem", 4)]);
    assert!(report.classes.iter().all(|c| c.recall.is_some_and(|r| r > 0.7)), "{report:?}");

    let mut c = Canvas::new(640, 480, 99);
    let want = [("coin", c.draw("coin", 101, 57, 32)), ("coin", c.draw("coin", 500, 401, 32)), ("gem", c.draw("gem", 303, 222, 40)), ("coin", c.draw("coin", 0, 200, 32)), ("gem", c.draw("gem", 600, 440, 40))];
    let options = DetectOptions::default();
    let all = find(&model, c.view(), &options);
    expect(&all, &want);
    assert!(all.windows(2).all(|w| w[0].confidence >= w[1].confidence) && all.iter().all(|d| (0.8..=1.0).contains(&d.confidence)));

    // Part of the image: the positions still refer to all of it.
    let region = Some(Rect { x: 280, y: 200, width: 100, height: 80 });
    expect(&find(&model, c.view(), &DetectOptions { region, ..options.clone() }), &want[2..3]);
    expect(&find(&model, c.view(), &DetectOptions { labels: vec![" GEM ".into()], ..options.clone() }), &[want[2], want[4]]);
    assert_eq!(find(&model, c.view(), &DetectOptions { limit: 2, ..options.clone() }), all[..2]);
    expect(&find(&model, Canvas::new(640, 480, 123).view(), &options), &[]);
    // Smaller than the object
    expect(&find(&model, Canvas::new(8, 8, 1).view(), &options), &[]);
    expect(&find(&model, Canvas::new(1, 300, 1).view(), &options), &[]);

    fails(model.detect(c.view(), &DetectOptions { labels: vec!["x".into()], ..options.clone() }, &|| true), "It knows coin, gem.");
    fails(model.detect(c.view(), &DetectOptions { region: Some(Rect { x: 600, y: 0, width: 41, height: 40 }), ..options.clone() }, &|| true), "not inside the image");
    fails(model.detect(c.view(), &DetectOptions { min_confidence: f32::NAN, ..options }, &|| true), "between 0 and 1");
}

#[test]
fn finds_other_sizes() {
    let model = trained(3, Sizes::Flexible);
    let mut c = Canvas::new(640, 480, 50);
    let want = [("coin", c.draw("coin", 50, 60, 48)), ("gem", c.draw("gem", 400, 100, 26)), ("coin", c.draw("coin", 300, 300, 20))];
    expect(&find(&model, c.view(), &DetectOptions { min_confidence: 0.5, ..Default::default() }), &want);
}

#[test]
fn learns_from_cut_out_objects() {
    let mut model = Model::new(Settings::default());
    for label in ["coin", "gem"] {
        let mut c = Canvas::new(36, 36, 7);
        c.draw(label, 0, 0, 36);
        assert!(model.add_object(c.view(), label, None, true).unwrap());
        assert!(!model.add_object(c.view(), label, None, true).unwrap());
    }
    for seed in 0..3 {
        model.add_background(Canvas::new(400, 300, seed).view()).unwrap();
    }
    let report = model.train(&|_| true).unwrap();
    // Too few images to tell how good it is
    assert!(report.classes.iter().all(|c| c.recall.is_none()) && report.warnings.iter().any(|w| w.contains("reliability is unknown")), "{report:?}");
    let mut c = Canvas::new(640, 480, 60);
    let want = [("coin", c.draw("coin", 50, 60, 36)), ("gem", c.draw("gem", 400, 101, 36))];
    expect(&find(&model, c.view(), &DetectOptions::default()), &want);
}

#[test]
fn files_keep_everything() {
    let model = trained(2, Sizes::Same);
    let mut c = Canvas::new(300, 300, 5);
    c.draw("coin", 100, 100, 32);
    let options = DetectOptions { min_confidence: 0.1, ..Default::default() };
    let found = find(&model, c.view(), &options);
    let bytes = model.to_bytes(true).unwrap();
    // The same images give the same model.
    let mut again = trained(2, Sizes::Same);
    assert_eq!(find(&again, c.view(), &options), found);
    let mut full = Model::from_bytes(&bytes).unwrap();
    assert_eq!((find(&full, c.view(), &options), full.info()), (found.clone(), model.info()));
    assert_eq!(full.to_bytes(true).unwrap(), bytes);
    // Training goes on after loading.
    full.add_background(Canvas::new(300, 200, 77).view()).unwrap();
    assert!(full.info().needs_training);
    full.train(&|_| true).unwrap();
    assert_eq!((full.info().revision, full.info().needs_training), (2, false));

    let small = again.to_bytes(false).unwrap();
    assert!(small.len() < bytes.len());
    again = Model::from_bytes(&small).unwrap();
    assert_eq!((find(&again, c.view(), &options), again.info().images), (found, 0));
    fails(again.train(&|_| true), "no labelled training images");
    fails(untrained(1, Sizes::Same).to_bytes(false), "not trained yet");
    assert_eq!(Model::from_bytes(&untrained(1, Sizes::Same).to_bytes(true).unwrap()).unwrap().info().labels, ["coin", "gem"]);
}

/// `bytes` with a correct checksum.
fn sealed(mut bytes: Vec<u8>) -> Vec<u8> {
    let end = bytes.len() - 4;
    let sum = crc32fast::hash(&bytes[..end]);
    bytes[end..].copy_from_slice(&sum.to_le_bytes());
    bytes
}

#[test]
fn damaged_files_are_refused() {
    let bytes = trained(1, Sizes::Same).to_bytes(true).unwrap();
    fails(Model::from_bytes(b""), "not a recognition model");
    fails(Model::from_bytes(b"MMVISION"), "damaged");
    for cut in [9, 12, 15, 16, 19, 20, 500, bytes.len() / 2, bytes.len() - 1] {
        fails(Model::from_bytes(&bytes[..cut]), "damaged");
    }
    let changed = |at: usize, to: &[u8]| { let mut b = bytes.clone(); b[at..at + to.len()].copy_from_slice(to); b };
    fails(Model::from_bytes(&changed(bytes.len() / 2, &[1, 2, 3, 4, 5])), "damaged");
    fails(Model::from_bytes(&sealed(changed(8, &2u32.to_le_bytes()))), "newer version of MonoMacro (format 2");
    fails(Model::from_bytes(&sealed(changed(12, &u32::MAX.to_le_bytes()))), "damaged");

    // Changes that keep the checksum correct, as in a file made to do harm: never a crash.
    let header = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    let replace = |from: &str, to: &str| {
        let at = bytes.windows(from.len()).position(|w| w == from.as_bytes()).unwrap_or_else(|| panic!("no {from}"));
        assert_eq!(from.len(), to.len());
        sealed(changed(at, to.as_bytes()))
    };
    fails(Model::from_bytes(&replace("\"engine\":\"channels\"", "\"engine\":\"neuronal\"")), "does not know");
    fails(Model::from_bytes(&replace("\"version\":1", "\"version\":9")), "does not know");
    for (from, to) in [("\"cols\":", "\"cols\":9"), ("\"rows\":", "\"rows\":0"), ("\"low\":", "\"low\":7"), ("\"exemplar_count\":", "\"exemplar_count\":9")] {
        let at = bytes.windows(from.len()).position(|w| w == from.as_bytes()).unwrap();
        fails(Model::from_bytes(&sealed(changed(at, to.as_bytes()))), "damaged");
    }
    // Weights that are not numbers
    let inner = 16 + header;
    let weights = inner + 4 + u32::from_le_bytes(bytes[inner..inner + 4].try_into().unwrap()) as usize;
    fails(Model::from_bytes(&sealed(changed(weights, &f32::NAN.to_le_bytes()))), "damaged");
    let mut state = 1u32;
    for _ in 0..400 {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let at = 12 + (state >> 8) as usize % (weights - 12);
        if let Ok(mut model) = Model::from_bytes(&sealed(changed(at, &[state as u8]))) {
            let image = Canvas::new(60, 60, 1);
            let _ = model.detect(image.view(), &DetectOptions::default(), &|| true);
            let _ = model.add_background(image.view());
        }
    }
}

#[test]
fn unusable_samples_are_refused() {
    let mut model = untrained(1, Sizes::Same);
    let c = Canvas::new(100, 100, 3);
    let at = |x, y, width, height| Some(Rect { x, y, width, height });
    fails(View::new(10, 10, &[0; 399]), "incomplete");
    fails(View::new(0, 10, &[]), "empty");
    fails(model.add_object(c.view(), "  ", None, true), "Enter a label");
    fails(model.add_object(c.view(), "a\nb", None, true), "at most 60");
    fails(model.add_object(c.view(), "x", at(90, 0, 11, 11), true), "not inside the image");
    fails(model.add_object(c.view(), "x", at(u32::MAX, 0, 11, 11), true), "not inside the image");
    fails(model.add_object(c.view(), "x", at(0, 0, 7, 20), true), "at least 8 × 8");
    assert!(model.add_object(c.view(), "COIN", at(0, 0, 20, 20), true).unwrap());
    assert!(!model.add_object(c.view(), "coin", at(0, 0, 20, 20), true).unwrap());
    fails(model.add_object(c.view(), "gem", at(0, 0, 20, 20), true), "already labelled as \"coin\"");
    fails(model.add_background(c.view()), "already shows an object");
    assert_eq!(model.info().labels, ["coin", "gem"]);
    for i in 2..MAX_LABELS {
        model.add_object(c.view(), &format!("l{i}"), at(i as u32 % 50, 40, 20, 20 + i as u32 / 50), true).unwrap();
    }
    fails(model.add_object(c.view(), "one more", at(60, 60, 20, 20), true), "at most 100 labels");
    fails(Model::new(Settings::default()).train(&|_| true), "no labelled");
    fails(untrained(1, Sizes::Same).detect(c.view(), &DetectOptions::default(), &|| true), "trained first");
}

#[test]
fn strange_images_train_without_crashing() {
    // Plain colours, tiny, very flat and very large objects, an object as large as its image
    let mut model = Model::new(Settings { sizes: Sizes::Flexible });
    let plain = |w: u32, h: u32, v: u8| Canvas { width: w, height: h, rgba: vec![v; (w * h * 4) as usize] };
    model.add_object(plain(8, 8, 0).view(), "clear", None, true).unwrap();
    model.add_object(plain(8, 8, 255).view(), "white", None, true).unwrap();
    model.add_object(plain(500, 8, 90).view(), "line", None, true).unwrap();
    model.add_object(plain(9, 700, 91).view(), "line", None, true).unwrap();
    model.add_object(Canvas::new(1500, 900, 4).view(), "screen", None, true).unwrap();
    model.add_object(plain(300, 300, 7).view(), "part", Some(Rect { x: 0, y: 0, width: 300, height: 299 }), false).unwrap();
    let report = model.train(&|_| true).unwrap();
    assert!(report.warnings.iter().any(|w| w.contains("proportions")), "{report:?}");
    let again = Model::from_bytes(&model.to_bytes(true).unwrap()).unwrap();
    for image in [Canvas::new(500, 400, 8), plain(300, 300, 7), plain(3, 3, 0)] {
        find(&again, image.view(), &DetectOptions { min_confidence: 0.0, ..Default::default() });
    }
}

#[test]
fn cancelling_keeps_the_previous_detector() {
    let mut model = trained(2, Sizes::Same);
    let before = model.info();
    let calls = AtomicUsize::new(0);
    model.train(&|_| { calls.fetch_add(1, Ordering::Relaxed); true }).unwrap();
    let all = calls.load(Ordering::Relaxed);
    let mut model = trained(2, Sizes::Same);
    for stop in [0, 1, all / 3, all / 2, all - 2] {
        let calls = AtomicUsize::new(0);
        assert_eq!(model.train(&|_| calls.fetch_add(1, Ordering::Relaxed) < stop), Err(Error::Cancelled), "{stop} of {all}");
        assert_eq!(model.info().revision, before.revision);
    }
    let c = Canvas::new(300, 300, 1);
    assert_eq!(model.detect(c.view(), &DetectOptions::default(), &|| false), Err(Error::Cancelled));
}

/// The pictures of the macro "Recognition demo".
#[test]
fn the_demo_finds_everything() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/recognition-demo");
    let open = |file: &str| image::open(folder.join(file)).unwrap().into_rgba8();
    let labels: serde_json::Value = serde_json::from_slice(&std::fs::read(folder.join("labels.json")).unwrap()).unwrap();
    let objects = |key: &str| -> Vec<(String, String, Rect)> {
        let entry = |o: &serde_json::Value| (o["file"].as_str().unwrap().into(), o["label"].as_str().unwrap().into(), serde_json::from_value(o.clone()).unwrap());
        labels[key].as_array().unwrap().iter().map(entry).collect()
    };
    let mut model = Model::new(Settings::default());
    for (file, label, area) in objects("training") {
        let image = open(&file);
        model.add_object(View::new(image.width(), image.height(), &image).unwrap(), &label, Some(area), true).unwrap();
    }
    let empty = open("empty.png");
    model.add_background(View::new(empty.width(), empty.height(), &empty).unwrap()).unwrap();
    model.train(&|_| true).unwrap();
    let test = open("test.png");
    let want = objects("test");
    let want: Vec<(&str, Rect)> = want.iter().map(|(_, label, area)| (&**label, *area)).collect();
    expect(&find(&model, View::new(test.width(), test.height(), &test).unwrap(), &DetectOptions::default()), &want);
}
