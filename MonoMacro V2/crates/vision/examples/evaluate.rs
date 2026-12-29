//! Trains a model from a description and measures how it does on other images:
//! `cargo run --release -p monomacro-vision --example evaluate -- plan.json`
//!
//! ```json
//! { "sizes": "same", "confidence": 0.8,
//!   "train": [{ "file": "a.png", "objects": [["coin", 10, 20, 32, 32]], "surroundings": true },
//!             { "file": "coin.png", "cutout": "coin" }, { "file": "empty.png" }],
//!   "test": [{ "file": "b.png", "objects": [["coin", 50, 60, 32, 32]] }] }
//! ```

use monomacro_vision::{DetectOptions, Model, Rect, Settings, View, USUAL_CONFIDENCE};
use serde::Deserialize;
use std::path::Path;
use std::time::Instant;

#[derive(Deserialize)]
struct Plan {
    #[serde(default)]
    sizes: monomacro_vision::Sizes,
    confidence: Option<f32>,
    train: Vec<Picture>,
    test: Vec<Picture>,
}

#[derive(Deserialize)]
struct Picture {
    file: String,
    #[serde(default)]
    objects: Vec<(String, u32, u32, u32, u32)>,
    cutout: Option<String>,
    #[serde(default)]
    surroundings: bool,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).ok_or("Give the path of a plan.")?;
    let plan: Plan = serde_json::from_slice(&std::fs::read(&path)?)?;
    let folder = Path::new(&path).parent().unwrap_or(Path::new("."));
    let open = |file: &str| image::open(folder.join(file)).map(|i| i.into_rgba8());
    let mut model = Model::new(Settings { sizes: plan.sizes });
    for p in &plan.train {
        let image = open(&p.file)?;
        let view = View::new(image.width(), image.height(), &image)?;
        match &p.cutout {
            Some(label) => _ = model.add_object(view, label, None, false)?,
            None if p.objects.is_empty() => _ = model.add_background(view)?,
            None => {
                for (label, x, y, width, height) in &p.objects {
                    model.add_object(view, label, Some(Rect { x: *x, y: *y, width: *width, height: *height }), p.surroundings)?;
                }
            }
        }
    }
    let report = model.train(&|_| true)?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    println!("file: {} KB, {} KB with images", model.to_bytes(false)?.len() / 1024, model.to_bytes(true)?.len() / 1024);
    let (mut right, mut wrong, mut missed) = (0, 0, 0);
    for p in &plan.test {
        let image = open(&p.file)?;
        let start = Instant::now();
        let found = model.detect(View::new(image.width(), image.height(), &image)?, &DetectOptions { min_confidence: plan.confidence.unwrap_or(USUAL_CONFIDENCE), ..Default::default() }, &|| true)?;
        println!("{} ({} × {}): {} ms", p.file, image.width(), image.height(), start.elapsed().as_millis());
        let mut open: Vec<_> = p.objects.clone();
        for f in &found {
            let overlap = |o: &(String, u32, u32, u32, u32)| {
                let side = |a: u32, aw: u32, b: u32, bw: u32| f64::from((a + aw).min(b + bw).saturating_sub(a.max(b)));
                let common = side(f.x, f.width, o.1, o.3) * side(f.y, f.height, o.2, o.4);
                common / (f64::from(f.width * f.height) + f64::from(o.3 * o.4) - common)
            };
            let hit = open.iter().position(|o| o.0 == f.label && overlap(o) >= 0.5);
            println!("  {} {:.2} at {}, {} ({} × {}) {}", f.label, f.confidence, f.x, f.y, f.width, f.height, if hit.is_some() { "" } else { "WRONG" });
            match hit {
                Some(n) => {
                    open.remove(n);
                    right += 1;
                }
                None => wrong += 1,
            }
        }
        missed += open.len();
        open.iter().for_each(|o| println!("  MISSED {o:?}"));
    }
    println!("right {right}, wrong {wrong}, missed {missed}");
    Ok(())
}
