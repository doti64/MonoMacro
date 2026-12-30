//! Recognition steps. The recognition itself is tested in crates/vision.

mod common;

use common::{result, value, Bench};
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::picture::Picture;
use serde_json::{json, Value as Json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Grey tiles with red-white targets at the given places.
fn scene(width: u32, height: u32, seed: u32, targets: &[(u32, u32)]) -> Arc<Picture> {
    let mut rgba = Vec::new();
    for y in 0..height {
        for x in 0..width {
            let tile = ((x / 20 * 7 + y / 14 * 13 + seed * 5) % 23 * 4 + 60) as u8;
            let ring = targets.iter().find_map(|(l, t)| {
                let (dx, dy) = (x as f32 - *l as f32 - 15.5, y as f32 - *t as f32 - 15.5);
                Some((dx * dx + dy * dy).sqrt()).filter(|r| *r < 16.0)
            });
            rgba.extend(match ring {
                Some(r) if (r / 5.4) as u32 % 2 == 0 => [220, 30, 30, 255],
                Some(_) => [250, 250, 250, 255],
                None => [tile, tile, tile, 255],
            });
        }
    }
    Picture::new(width, height, rgba).unwrap()
}

fn teach(b: &mut Bench, model: &str) {
    b.ok("vision.create", json!({ "model": model }));
    for i in 0..3 {
        let at = (20 + i * 70, 30 + i * 40);
        b.images = vec![scene(320, 240, i, &[at])];
        b.ok("vision.add", json!({ "model": model, "image": ["a"], "label": "target", "area": "region", "x": at.0, "y": at.1, "width": 32, "height": 32, "surroundings": true }));
    }
}

fn detect(b: &mut Bench, more: Json) -> Result<monomacro_core::modules::Reply, Fault> {
    let mut params = json!({ "model": "m", "image": ["a"], "area": "full", "labels": "", "confidence": 80, "limit": 100, "offsetX": 0, "offsetY": 0 });
    params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    b.run("vision.detect", params)
}

fn number(reply: &monomacro_core::modules::Reply, key: &str) -> f64 {
    match value(reply, key) {
        Value::Num(n) => n,
        other => panic!("{key}: {}", other.to_text()),
    }
}

#[test]
fn from_images_to_results() {
    let mut b = Bench::new();
    teach(&mut b, "m");
    b.images = vec![scene(320, 240, 9, &[])];
    b.ok("vision.add", json!({ "model": "m", "image": ["a"], "what": "background" }));
    assert!(b.ok("vision.add", json!({ "model": "m", "image": ["a"], "what": "background" })).message.contains("already has"));
    let report: Json = serde_json::from_str(&result(&b.ok("vision.train", json!({ "model": "m" })))).unwrap();
    assert_eq!((&report["classes"][0]["label"], &report["classes"][0]["samples"]), (&json!("target"), &json!(3)));
    b.ok("vision.save", json!({ "model": "m", "path": "@write/m.mmvision", "withImages": false }));

    b.images = vec![scene(400, 300, 20, &[(100, 60), (300, 200)])];
    let reply = detect(&mut b, json!({ "offsetX": -1000, "offsetY": 50 })).unwrap();
    let list: Vec<Json> = serde_json::from_str(&result(&reply)).unwrap();
    assert_eq!((list.len(), number(&reply, "count")), (2, 2.0), "{list:?}");
    let near = |v: &Json, want: i64| (v.as_i64().unwrap() - want).abs() <= 3;
    assert!(list.iter().any(|d| near(&d["x"], -900) && near(&d["y"], 110) && near(&d["centerX"], -884) && near(&d["width"], 32)), "{list:?}");
    assert_eq!((value(&reply, "best").to_text().as_ref(), json!(number(&reply, "bestX") as i64)), ("target", list[0]["centerX"].clone()));
    assert!((0.8..=1.0).contains(&number(&reply, "bestConfidence")));
    let part = detect(&mut b, json!({ "area": "region", "x": 260, "y": 160, "width": 120, "height": 120, "labels": "TARGET" })).unwrap();
    assert!(number(&part, "count") == 1.0 && (number(&part, "bestX") - 316.0).abs() <= 3.0);

    // Missing folders are created, but only where macros may write.
    b.ok("vision.save", json!({ "model": "m", "path": "@write/new/deep/m.mmvision", "withImages": false }));
    b.ok("vision.load", json!({ "model": "deep", "path": "@write/new/deep/m.mmvision" }));
    for place in ["read", "outside"] {
        b.fail("vision.save", json!({ "model": "m", "path": format!("@{place}/new/m.mmvision"), "withImages": false }), "");
        assert!(!b.path(&format!("{place}/new")).exists());
    }

    // Independent models at the same time
    teach(&mut b, "other");
    b.ok("vision.load", json!({ "model": "copy", "path": "@write/m.mmvision" }));
    b.ok("vision.close", json!({ "model": "m" }));
    b.images = vec![scene(400, 300, 21, &[])];
    let none = detect(&mut b, json!({ "model": "copy" })).unwrap();
    assert_eq!((result(&none).as_str(), number(&none, "count"), value(&none, "best").to_text().as_ref()), ("[]", 0.0, ""));
    let info: Json = serde_json::from_str(&result(&b.ok("vision.info", json!({ "model": "copy" })))).unwrap();
    assert_eq!((&info["trained"], &info["labels"], &info["images"]), (&json!(true), &json!(["target"]), &json!(0)));
    match detect(&mut b, json!({ "model": "other" })) {
        Err(Fault::Failed(e)) => assert!(e.contains("trained first"), "{e}"),
        _ => panic!("untrained model worked"),
    }
}

#[test]
fn mistakes_are_explained_and_keep_the_model() {
    let mut b = Bench::new();
    b.images = vec![scene(100, 100, 1, &[])];
    b.fail("vision.train", json!({ "model": "m" }), "There is no model \"m\"");
    b.fail("vision.create", json!({ "model": " " }), "Enter a model name.");
    b.ok("vision.create", json!({ "model": "m" }));
    b.fail("vision.create", json!({ "model": "m" }), "already a model");
    b.fail("vision.train", json!({ "model": "m" }), "no labelled training images");
    b.fail("vision.add", json!({ "model": "m", "image": ["a"], "label": "x", "area": "region", "x": 90, "y": 0, "width": 20, "height": 20 }), "not inside the image");
    b.fail("vision.save", json!({ "model": "m", "path": "@write/x.mmvision", "withImages": false }), "not trained yet");
    b.fail("vision.save", json!({ "model": "m", "path": "@write/no/x.mmvision", "withImages": false }), "not trained yet");
    assert!(!b.path("write/no").exists());
    // The failures did not remove it.
    b.ok("vision.info", json!({ "model": "m" }));
    b.fail("vision.save", json!({ "model": "m", "path": "@read/x.mmvision", "withImages": true }), "");
    b.fail("vision.save", json!({ "model": "m", "path": "@outside/x.mmvision", "withImages": true }), "");
    b.fail("vision.save", json!({ "model": "m", "path": "@write/x.mmvision", "withImages": true, "overwrite": true }), "");
    b.ok("vision.save", json!({ "model": "m", "path": "@write/x.mmvision", "withImages": true }));
    b.fail("vision.save", json!({ "model": "m", "path": "@write/x.mmvision", "withImages": true }), "already exists");
    b.put("read/bad.mmvision", "something else");
    b.fail("vision.load", json!({ "model": "m", "path": "@read/bad.mmvision" }), "not a recognition model");
    b.fail("vision.load", json!({ "model": "m", "path": "@read/none.mmvision" }), "no model file");
    b.fail("vision.load", json!({ "model": "m", "path": "@outside/none.mmvision" }), "");
    b.ok("vision.info", json!({ "model": "m" }));
    for i in 0..19 {
        b.ok("vision.create", json!({ "model": format!("n{i}") }));
    }
    b.fail("vision.create", json!({ "model": "one more" }), "More than 20 models");
    b.fail("vision.close", json!({ "model": "none" }), "There is no model");
    assert_eq!(b.leftovers(), 0);
}

#[test]
fn dry_runs_change_nothing() {
    let mut b = Bench::with(&[], true);
    teach(&mut b, "m");
    b.ok("vision.train", json!({ "model": "m" }));
    b.ok("vision.save", json!({ "model": "m", "path": "@write/m.mmvision", "withImages": true }));
    assert!(!b.path("write/m.mmvision").exists());
    b.ok("vision.save", json!({ "model": "m", "path": "@write/new/m.mmvision", "withImages": true }));
    assert!(!b.path("write/new").exists());
    b.ok("vision.load", json!({ "model": "m", "path": "@write/m.mmvision" }));
    assert_eq!(number(&detect(&mut b, json!({})).unwrap(), "count"), 0.0);
    b.fail("vision.load", json!({ "model": "m", "path": "@outside/m.mmvision" }), "");
}

/// Large images, so that training takes a while.
fn large(b: &mut Bench) {
    b.ok("vision.create", json!({ "model": "m", "sizes": "flexible" }));
    for i in 0..6 {
        let at = (100 + i * 170, 90 + i * 60);
        b.images = vec![scene(1920, 1080, i, &[at])];
        b.ok("vision.add", json!({ "model": "m", "image": ["a"], "label": "target", "area": "region", "x": at.0, "y": at.1, "width": 32, "height": 32, "surroundings": true }));
    }
}

#[test]
fn training_reports_progress() {
    let mut b = Bench::new();
    large(&mut b);
    b.ok("vision.train", json!({ "model": "m" }));
    assert!(b.log.iter().any(|l| l.starts_with("Training \"m\": ") && l.contains('%')), "{:?}", b.log);
}

#[test]
fn training_stops_with_the_run() {
    let mut b = Bench::new();
    large(&mut b);
    let control = b.control.clone();
    let start = Instant::now();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(700));
        control.stop();
    });
    assert!(matches!(b.run("vision.train", json!({ "model": "m" })), Err(Fault::Stopped)), "finished before the stop");
    let took = start.elapsed();
    assert!(took < Duration::from_millis(2200), "{took:?}");
}

/// Memory after thousands of steps: `cargo test --release -p monomacro-modules --test vision soak -- --ignored --nocapture`
#[test]
#[ignore]
fn soak() {
    let mut b = Bench::new();
    teach(&mut b, "m");
    b.ok("vision.train", json!({ "model": "m" }));
    b.ok("vision.save", json!({ "model": "m", "path": "@full/m.mmvision", "withImages": true }));
    let start = Instant::now();
    let mut n = 0;
    while start.elapsed() < Duration::from_secs(40) {
        b.images = vec![scene(640, 480, n, &[(n % 600, n % 440)])];
        for _ in 0..20 {
            detect(&mut b, json!({})).unwrap();
        }
        b.ok("vision.load", json!({ "model": "m", "path": "@full/m.mmvision" }));
        if n % 20 == 0 {
            b.ok("vision.train", json!({ "model": "m" }));
            b.ok("vision.save", json!({ "model": "m", "path": "@full/m.mmvision", "withImages": true, "overwrite": true }));
        }
        if n % 50 == 0 {
            println!("{n} rounds after {:?}, process {}", start.elapsed(), std::process::id());
        }
        n += 1;
    }
    println!("{n} rounds");
}

#[test]
fn tasks_share_models() {
    let mut b = Bench::new();
    large(&mut b);
    let mut trainer = b.task();
    let control = trainer.control.clone();
    let thread = std::thread::spawn(move || trainer.run("vision.train", json!({ "model": "m" })).is_err());
    std::thread::sleep(std::time::Duration::from_millis(150));
    // Waits while the other task changes the model. That one is stopped, but the model stays.
    let stopper = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(100));
        control.stop();
    });
    let info: Json = serde_json::from_str(&result(&b.ok("vision.info", json!({ "model": "m" })))).unwrap();
    assert_eq!((&info["trained"], &info["images"]), (&json!(false), &json!(6)));
    assert!(thread.join().unwrap(), "the training was stopped");
    stopper.join().unwrap();
}
