//! The steps of the built-in modules inside of macros.

mod common;

use common::{run, VirtualHost};
use monomacro_core::actions::{self, FieldKind};
use monomacro_core::expr::{expression_error, Value};
use monomacro_core::io;
use monomacro_core::model::{Macro, RunStatus};
use monomacro_core::modules::Reply;
use monomacro_core::picture::Picture;
use monomacro_core::{tags, validate};
use serde_json::{json, Map, Value as Json};

/// Written by tests/modules.test.ts.
fn editor() -> Json {
    serde_json::from_slice(include_bytes!("fixtures/modules.json")).unwrap()
}

#[test]
fn definitions_match_the_editor() {
    let data = editor();
    let mut checked = 0;
    for want in data["actions"].as_array().unwrap() {
        let kind = want["type"].as_str().unwrap();
        let def = actions::def(kind);
        assert_eq!(def.kind, kind);
        assert_eq!(want["title"], def.title);
        assert_eq!(want["defaults"], json!(actions::defaults(kind)), "{kind}");
        let fields: Vec<Json> = def
            .fields
            .iter()
            .map(|f| {
                let mut out = json!({ "key": f.key, "label": f.label });
                let name = match &f.kind {
                    FieldKind::Number { min, max, .. } => {
                        out["min"] = json!(*min as i64);
                        out["max"] = json!(*max as i64);
                        "number"
                    }
                    FieldKind::Select(options) => {
                        out["options"] = json!(options);
                        "select"
                    }
                    FieldKind::Text => "text",
                    FieldKind::Checkbox => "checkbox",
                    FieldKind::Output | FieldKind::ImageOutput => {
                        out["image"] = json!(matches!(f.kind, FieldKind::ImageOutput));
                        "output"
                    }
                    FieldKind::Images(max) => {
                        out["max"] = json!(max);
                        "images"
                    }
                    FieldKind::Webhook => "webhook",
                    FieldKind::Task => "task",
                    FieldKind::App => "app",
                    FieldKind::Color => "color",
                    _ => "other",
                };
                out["type"] = name.into();
                out
            })
            .collect();
        for (got, want) in fields.iter().zip(want["params"].as_array().unwrap()) {
            // The engine never shows the labels of outputs.
            if got["type"] == "output" {
                assert_eq!((&got["key"], &got["type"], &got["image"]), (&want["key"], &want["type"], &want["image"]), "{kind}");
            } else {
                assert_eq!(got, want, "{kind}");
            }
        }
        assert_eq!(fields.len(), want["params"].as_array().unwrap().len(), "{kind}");
        for case in want["cases"].as_array().unwrap() {
            let mut params = actions::defaults(kind);
            params.extend(case["params"].as_object().unwrap().clone());
            assert_eq!(case["summary"], actions::summary(kind, &params), "{kind} {params:?}");
            // Details of JSON errors differ.
            let problem = actions::validate(kind, &params).map(|p| if p.contains("not valid JSON") { "The body is not valid JSON.".into() } else { p });
            assert_eq!(case["problem"], json!(problem), "{kind} {params:?}");
            checked += 1;
        }
    }
    assert_eq!(checked, 43 * 10 + 94);
}

#[test]
fn missing_confidence_is_the_usual_one() {
    use monomacro_core::modules::{build, Call, Vision};
    let call = build("vision.detect", json!({ "model": "m", "image": ["a"] }).as_object().unwrap());
    let Ok(Call::Vision { step: Vision::Detect { confidence, limit, .. }, .. }) = call else { panic!("{call:?}") };
    assert_eq!((confidence, limit), (0.8, 100));
}

#[test]
fn functions_match_the_editor() {
    let known = ["a", "json"].into_iter().collect();
    for case in editor()["expressions"].as_array().unwrap() {
        let src = case["src"].as_str().unwrap();
        assert_eq!(case["problem"], json!(expression_error(src, &known)), "{src}");
    }
}

#[test]
fn tags_match_the_editor() {
    let names: Vec<&str> = tags::TAGS.iter().map(|(name, _)| *name).collect();
    assert_eq!(editor()["tags"], json!(names));
    for case in editor()["texts"].as_array().unwrap() {
        let parts = tags::split(case["text"].as_str().unwrap(), |name| matches!(name, "a" | "json")).into_iter().map(|part| match part {
            tags::Part::Text(text) => json!({ "text": text }),
            tags::Part::Tag(source, _) => json!({ "tag": source }),
        });
        assert_eq!(case["parts"], parts.collect::<Json>(), "{}", case["text"]);
    }
}

#[test]
fn texts_with_tags() {
    let log = |message: &str| ("flow.log", json!({ "message": message }), json!({}));
    let mut mac = chain(&[
        ("flow.wait", json!({ "ms": 65_000 }), json!({})),
        log("Started ${Macro} at ${StartTime}, now ${Time}, after ${Elapsed}"),
        log("${n + 1} ${upper(t)} ${unknown}"),
        // Is not run
        ("flow.comment", json!({ "text": "${1/0}" }), json!({})),
    ]);
    mac.name = "Farm".into();
    assert_eq!(validate::errors(&mac), []);
    let mut host = VirtualHost::default();
    let result = run(&mac, &mut host);
    assert_eq!(result.error, None);
    let logs = host.logs().join("\n");
    assert!(logs.contains("Started Farm at 3:46 PM, now 3:47 PM, after 1m 5s"), "{logs}");
    assert!(logs.contains(" ${unknown}"), "{logs}");

    // Checked with the real value when the step runs, not with the text of the tag
    let problems = |url: &str| validate::errors(&chain(&[("http.request", json!({ "url": url }), json!({}))])).len();
    assert_eq!((problems("${t}"), problems("${unknown}"), problems("x")), (0, 1, 1));
    let key = chain(&[("key.press", json!({ "key": "${t}" }), json!({}))]);
    assert_eq!(validate::errors(&key).len(), 1);

    let failed = run(&chain(&[log("${1/0}")]), &mut VirtualHost::default());
    assert_eq!(failed.error.as_deref(), Some("Log message: Division by zero."));
}

/// Steps in a row with the variables `t` (text), `n` (number) and `e` (text).
fn chain(steps: &[(&str, Json, Json)]) -> Macro {
    let actions: Vec<Json> = steps.iter().enumerate().map(|(i, (kind, params, bindings))| json!({ "id": format!("s{i}"), "type": kind, "params": params, "bindings": bindings, "order": i })).collect();
    let connections: Vec<Json> = (1..steps.len()).map(|i| json!({ "from": format!("s{}", i - 1), "fromPort": "out", "to": format!("s{i}") })).collect();
    let variable = |name: &str, kind: &str, value: Json| json!({ "id": name, "name": name, "type": kind, "value": value });
    let variables = [variable("t", "text", json!("old")), variable("n", "number", json!(0)), variable("e", "text", json!("old"))];
    let raw = json!({ "id": "m", "name": "Test", "entry": {}, "actions": actions, "connections": connections, "variables": variables });
    io::sanitize(&raw, None).unwrap().mac
}

fn show() -> (&'static str, Json, Json) {
    ("key.type", json!({}), json!({ "text": "t + '|' + n + '|' + e" }))
}

fn answer(status: f64, text: &str, failure: Option<&str>) -> Reply {
    Reply { failure: failure.map(Into::into), ..Reply::new("done") }.with("status", Value::Num(status)).with("result", text.into())
}

#[test]
fn results_go_to_variables() {
    let request = json!({ "url": "https://example.com", "result": "t", "status": "n", "errorTo": "e", "onError": "continue" });
    let mac = chain(&[("http.request", request, json!({ "url": "'https://example.com/' + encode(t)" })), show()]);
    assert_eq!(validate::errors(&mac).len(), 0);
    let mut host = VirtualHost { replies: vec![answer(200.0, "body", None)], ..Default::default() };
    let result = run(&mac, &mut host);
    assert_eq!(result.status, RunStatus::Success, "{:?}", result.error);
    assert!(host.ops[0].contains("https://example.com/old"), "{}", host.ops[0]);
    // A success clears the error.
    assert_eq!(host.ops[1], "type body|200|");
}

#[test]
fn failures_stop_or_continue() {
    let request = |on_error: &str| json!({ "url": "https://example.com", "result": "t", "status": "n", "errorTo": "e", "onError": on_error });
    let host = || VirtualHost { replies: vec![answer(500.0, "oops", Some("Server error."))], ..Default::default() };

    let mut h = host();
    let result = run(&chain(&[("http.request", request("stop"), json!({})), show()]), &mut h);
    assert_eq!((result.status, result.error.as_deref(), h.ops.len()), (RunStatus::Error, Some("HTTP request: Server error."), 1));

    let mut h = host();
    let result = run(&chain(&[("http.request", request("continue"), json!({})), show()]), &mut h);
    assert_eq!(result.status, RunStatus::Success);
    // The answer is there as well.
    assert_eq!(h.ops[1], "type oops|500|HTTP request: Server error.");
    assert!(h.logs().iter().any(|l| l.contains("Server error. The macro goes on.")));

    // Also when the parameters only turn out to be wrong during the run.
    let mut h = VirtualHost::default();
    let result = run(&chain(&[("file.read", json!({ "path": "x", "errorTo": "e", "onError": "continue" }), json!({ "path": "''" })), show()]), &mut h);
    assert_eq!((result.status, h.ops.len()), (RunStatus::Success, 1));
    assert!(h.ops[0].contains("Enter a path."), "{}", h.ops[0]);

    // Stopping is not a failure.
    let mut h = VirtualHost { stop_after: 1, ..Default::default() };
    let result = run(&chain(&[("http.request", request("continue"), json!({})), show()]), &mut h);
    assert_eq!((result.status, h.ops.len()), (RunStatus::Stopped, 1));
}

#[test]
fn unsuitable_and_missing_variables() {
    let mut h = VirtualHost { replies: vec![answer(200.0, &"text".repeat(5000), None)], ..Default::default() };
    let result = run(&chain(&[("http.request", json!({ "url": "https://example.com", "result": "n" }), json!({}))]), &mut h);
    let error = result.error.unwrap();
    assert!(error.contains("The variable \"n\" cannot hold the result") && error.len() < 600, "{error}");

    let problem = |params: Json| validate::errors(&chain(&[("file.read", params, json!({}))])).pop().map(|i| i.message);
    assert_eq!(problem(json!({ "path": "x", "result": "gone" })).as_deref(), Some("Read file: Variable \"gone\" does not exist here."));
    assert_eq!(problem(json!({ "path": "x", "result": "" })), None);
    assert_eq!(problem(json!({ "path": "x", "errorTo": "gone" })), None);
    assert!(problem(json!({ "path": "x", "errorTo": "gone", "onError": "continue" })).is_some());
}

#[test]
fn older_versions_do_not_get_these_steps() {
    for kind in ["file.read", "http.request", "ws.open", "screen.capture", "image.save", "discord.send", "vision.detect", "memory.read"] {
        let mac = io::sanitize(&json!({ "id": "m", "name": "T", "actions": [{ "id": "a", "type": kind, "params": {} }], "connections": [] }), None).unwrap().mac;
        let file: Json = serde_json::from_str(&io::serialize_file(&mac).unwrap()).unwrap();
        assert_eq!(file["version"], 2, "{kind}");
    }
}

#[test]
fn permissions_come_from_the_settings() {
    let dir = std::env::temp_dir().join(format!("monomacro-access-{}", std::process::id()));
    let mut store = monomacro_core::store::Store::open(&dir, None).unwrap();
    assert_eq!(store.access(), Default::default());
    let patch = json!({ "allowedFolders": [{ "path": "C:\\Data", "access": "full" }, { "path": "D:\\x", "access": "everything" }, { "path": "c:\\data", "access": "read" }, 5], "allowedSites": [" Example.com ", "example.com", 1] });
    let settings = store.update_settings(patch.as_object().unwrap().clone()).unwrap();
    store.update_settings(Map::from_iter([("theme".into(), json!("light"))])).unwrap();
    assert_eq!(json!(settings)["allowedFolders"], json!([{ "path": "C:\\Data", "access": "full" }, { "path": "D:\\x", "access": "read" }]));
    assert_eq!(store.access().sites, ["example.com"]);
    assert!(!store.access().all_files);
    for (value, want) in [(json!("true"), false), (json!(1), false), (json!(true), true)] {
        store.update_settings(Map::from_iter([("allowAllFiles".into(), value)])).unwrap();
        assert_eq!(store.access().all_files, want);
    }
    // Kept after a restart
    assert!(monomacro_core::store::Store::open(&dir, None).unwrap().access().all_files);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn memory_has_a_permission_of_its_own() {
    let dir = std::env::temp_dir().join(format!("monomacro-memory-access-{}", std::process::id()));
    let mut store = monomacro_core::store::Store::open(&dir, None).unwrap();
    let mut memory = |patch: Json| {
        store.update_settings(patch.as_object().unwrap().clone()).unwrap();
        store.access().memory
    };
    // Full access to files and networks does not include it.
    let other = memory(json!({ "allowAllFiles": true, "allowedSites": ["*"] }));
    assert_eq!((other.enabled, other.apps.len()), (false, 0));
    for unclear in [json!("true"), json!(1), json!(null)] {
        assert!(!memory(json!({ "allowMemory": unclear })).enabled);
    }
    // Only full paths of programs, and nothing that stands for all of them.
    let apps = json!(["C:\\Games\\Game.exe", "c:\\games\\game.EXE", "*", "game.exe", "C:\\Games\\*.exe", "C:\\Games", "C:/Games/b.exe", "\\\\pc\\share\\b.exe", 5]);
    let approved = memory(json!({ "allowMemory": true, "memoryApps": apps }));
    assert_eq!((approved.enabled, approved.apps), (true, vec!["C:\\Games\\Game.exe".to_owned(), "\\\\pc\\share\\b.exe".into()]));
    // Kept, but without effect
    let off = memory(json!({ "allowMemory": false }));
    assert_eq!((off.enabled, off.apps.len()), (false, 2));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Values of memory steps in conditions, in expressions and as input of a custom operation.
#[test]
fn memory_values_work_like_others() {
    let raw = json!({
        "id": "m", "name": "Test", "version": 2, "entry": {},
        "variables": [
            { "id": "a", "name": "hp", "type": "number", "value": 0 }, { "id": "b", "name": "fell", "type": "boolean", "value": false },
            { "id": "c", "name": "details", "type": "text", "value": "" }, { "id": "d", "name": "at", "type": "text", "value": "0x10000" }
        ],
        "operations": [{
            "id": "op", "name": "Report", "inputs": [{ "id": "i", "name": "lost", "type": "number", "value": 0 }],
            "actions": [{ "id": "r", "type": "key.type", "params": { "text": "lost ${lost}" } }], "connections": []
        }],
        "actions": [
            { "id": "s0", "type": "memory.read", "params": { "address": "", "value": "hp", "changed": "fell", "result": "details" }, "bindings": { "address": "number(at) + 16" }, "order": 0 },
            { "id": "s1", "type": "flow.if", "params": { "condition": { "type": "expr", "expression": "fell and hp < 50" } }, "order": 1 },
            { "id": "s2", "type": "custom.run", "params": { "target": "op", "args": { "i": "0 - json(details, 'difference')" } }, "order": 2 }
        ],
        "connections": [{ "from": "s0", "fromPort": "out", "to": "s1" }, { "from": "s1", "fromPort": "true", "to": "s2" }]
    });
    let mac = io::sanitize(&raw, None).unwrap().mac;
    assert_eq!(validate::errors(&mac), []);
    let reply = Reply::new("done").with("value", Value::Num(40.0)).with("changed", Value::Bool(true)).with("result", r#"{"difference":-60}"#.into());
    let mut host = VirtualHost { replies: vec![reply], ..Default::default() };
    let result = run(&mac, &mut host);
    assert_eq!(result.status, RunStatus::Success, "{:?}", result.error);
    assert!(host.ops[0].contains("offset: 65552"), "{}", host.ops[0]);
    assert_eq!(host.ops[1], "type lost 60");
}

/* ---- Images ---- */

fn image(width: u32, first: u8) -> Value {
    let mut rgba = vec![255; width as usize * 4];
    rgba[0] = first;
    Value::Image(Some(Picture::new(width, 1, rgba).unwrap()))
}

fn picture(value: Value) -> Reply {
    Reply::new("done").with("result", value)
}

/// `steps` with the image variables `shot` and `other` and the custom operation `Shrink`.
fn images(steps: Json, connections: Json) -> Macro {
    let raw = json!({
        "id": "m", "name": "Test", "version": 2, "entry": {},
        "variables": [{ "id": "a", "name": "shot", "type": "image", "value": "ignored" }, { "id": "b", "name": "other", "type": "image", "value": "" }, { "id": "c", "name": "t", "type": "text", "value": "" }],
        "operations": [{
            "id": "op", "name": "Shrink",
            "inputs": [{ "id": "i", "name": "source", "type": "image", "value": "" }],
            "outputs": [{ "id": "o", "name": "small", "type": "image", "value": "" }],
            "actions": [{ "id": "r", "type": "image.resize", "params": { "image": ["source"], "result": "small" } }],
            "connections": []
        }],
        "actions": steps, "connections": connections
    });
    io::sanitize(&raw, None).unwrap().mac
}

fn row(steps: Json) -> Macro {
    let n = steps.as_array().unwrap().len();
    let links: Vec<Json> = (1..n).map(|i| json!({ "from": format!("s{}", i - 1), "fromPort": "out", "to": format!("s{i}") })).collect();
    let steps = steps.as_array().unwrap().iter().enumerate().map(|(i, s)| { let mut s = s.clone(); s["id"] = json!(format!("s{i}")); s }).collect();
    images(steps, json!(links))
}

#[test]
fn images_go_from_step_to_step() {
    let mac = row(json!([
        { "type": "screen.capture", "params": { "result": "shot" } },
        { "type": "custom.run", "params": { "target": "op", "args": { "i": "shot" }, "results": { "o": "other" } } },
        { "type": "var.set", "params": { "name": "t", "value": "text(shot == other) + shot" } },
        { "type": "discord.send", "params": { "webhook": "w", "images": ["other", "shot"] } }
    ]));
    let kinds: Vec<_> = mac.body.actions.iter().map(|a| (a.kind.clone(), monomacro_core::actions::find(&a.kind).is_some())).collect();
    assert!(kinds.iter().all(|k| k.1), "{kinds:?}");
    assert_eq!(validate::errors(&mac), []);
    let mut host = VirtualHost { replies: vec![picture(image(4, 1)), picture(image(2, 2))], ..Default::default() };
    let result = run(&mac, &mut host);
    assert_eq!(result.status, RunStatus::Success, "{:?}", result.error);
    assert!(host.ops[1].starts_with("Resize") && host.ops[1].ends_with(" [4 × 1 1]"), "{:?}", host.ops);
    assert!(host.ops[2].ends_with(" [2 × 1 2] [4 × 1 1]"), "{:?}", host.ops);
    let log = host.logs().join("\n");
    assert!(log.contains("falseimage 4 × 1") && log.contains("source = image 4 × 1"), "{log}");
    // Pixels are never saved with the macro.
    let file = io::serialize_file(&mac).unwrap();
    assert!(!file.contains("ignored") && file.contains("\"image\""));
}

#[test]
fn images_stay_images() {
    let problem = |step: Json| validate::errors(&row(json!([step]))).pop().map(|i| i.message);
    for (step, want) in [
        (json!({ "type": "screen.capture", "params": { "result": "t" } }), "Capture screen: Variable \"t\" is not an image variable."),
        (json!({ "type": "file.read", "params": { "path": "x", "result": "shot" } }), "Read file: Variable \"shot\" is for images. Choose another one."),
        (json!({ "type": "image.resize", "params": { "image": ["t"] } }), "Resize image: Variable \"t\" is not an image variable."),
        (json!({ "type": "image.resize", "params": { "image": ["gone"] } }), "Resize image: Variable \"gone\" does not exist here."),
    ] {
        assert_eq!(problem(step).as_deref(), Some(want));
    }
    let fail = |step: Json| run(&row(json!([step])), &mut VirtualHost::default()).error.unwrap();
    assert_eq!(fail(json!({ "type": "image.resize", "params": { "image": ["shot"] } })), "Resize image: The variable \"shot\" contains no image yet.");
    let e = fail(json!({ "type": "var.set", "params": { "name": "shot", "value": "5" } }));
    assert!(e.contains("Only an image"), "{e}");
    let e = fail(json!({ "type": "var.set", "params": { "name": "t", "value": "shot" } }));
    assert!(e.contains("image variable"), "{e}");
}

#[test]
fn webhook_addresses_are_hidden_in_logs() {
    let secret = "https://discord.com/api/webhooks/123/S3cret-_x";
    let mac = row(json!([
        { "type": "flow.log", "params": { "message": format!("{secret} and {secret}?wait=true") } },
        { "type": "var.set", "params": { "name": "t", "value": format!("'{secret}'") } },
        { "type": "http.request", "params": { "url": secret } }
    ]));
    let mut host = VirtualHost { replies: vec![Reply { failure: Some(format!("Failed: {secret}")), ..Reply::default() }], ..Default::default() };
    let result = run(&mac, &mut host);
    let all = format!("{:?} {:?}", host.logs(), result.error);
    assert!(!all.contains("S3cret") && all.contains("webhooks/123/•••?wait=true"), "{all}");
    assert!(result.error.unwrap().contains("webhooks/123/•••"));
}
