//! Replays results recorded from the TypeScript engine of MonoMacro 1.

mod common;

use common::{run, VirtualHost};
use monomacro_core::actions::Button;
use monomacro_core::expr::{Env, Expr, Slot, Value};
use monomacro_core::recorder::{Raw, Recorder};
use monomacro_core::{io, validate};
use serde_json::{json, Value as Json};
use std::collections::BTreeMap;

fn fixture(name: &str) -> Json {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

/// Collects differences, so that one run shows all of them.
#[derive(Default)]
struct Report(Vec<String>);

impl Report {
    fn check(&mut self, what: String, got: &Json, want: &Json) -> bool {
        if got != want {
            self.0.push(format!("{what}\n   got: {}\n  want: {}", clip(got), clip(want)));
        }
        got == want
    }
    fn finish(self, total: usize) {
        assert!(self.0.is_empty(), "{} of {total} differ:\n{}", self.0.len(), self.0[..self.0.len().min(12)].join("\n"));
    }
}

fn clip(v: &Json) -> String {
    v.to_string().chars().take(700).collect()
}

/// Numbers as f64, so that 1 and 1.0 are equal.
fn plain(v: &Json) -> Json {
    match v {
        Json::Number(n) => json!(n.as_f64()),
        Json::Array(a) => a.iter().map(plain).collect(),
        Json::Object(o) => o.iter().map(|(k, v)| (k.clone(), plain(v))).collect::<serde_json::Map<_, _>>().into(),
        v => v.clone(),
    }
}

#[test]
fn expressions() {
    struct Vars<'a>(Vec<Value>, &'a [f64], usize);
    impl Env for Vars<'_> {
        fn get(&self, slot: Slot) -> Option<Value> {
            if let Slot::Local(i) = slot { self.0.get(i).cloned() } else { None }
        }
        fn random(&mut self) -> f64 {
            self.2 += 1;
            self.1[(self.2 - 1) % self.1.len()]
        }
    }
    let data = fixture("expressions");
    let vars = data["vars"].as_object().unwrap();
    let names: Vec<&String> = vars.keys().collect();
    let random: Vec<f64> = data["random"].as_array().unwrap().iter().filter_map(Json::as_f64).collect();
    let cases = data["cases"].as_array().unwrap();
    let mut report = Report::default();
    let mut added = 0;
    for case in cases {
        let src = case["src"].as_str().unwrap();
        // Functions that did not exist in MonoMacro 1
        if matches!(case["err"].as_str(), Some("Unknown function \"if\"." | "Unknown function \"lower\"." | "Unknown function \"replace\"." | "Unknown function \"upper\".")) {
            added += 1;
            continue;
        }
        let mut env = Vars(vars.values().filter_map(Value::from_json).collect(), &random, 0);
        let result = Expr::parse(src).and_then(|mut e| {
            e.each_var(&mut |name, slot| *slot = names.iter().position(|n| ***n == **name).map_or(Slot::Unknown, Slot::Local));
            e.eval(&mut env)
        });
        let got = match result {
            Ok(v) => json!({ "src": src, "ok": v }),
            Err(e) => json!({ "src": src, "err": e }),
        };
        report.check(src.into(), &plain(&got), &plain(case));
    }
    assert!(added < cases.len() / 10, "{added} skipped");
    report.finish(cases.len() - added);
}

#[test]
fn runs() {
    let data = fixture("runs");
    let cases = data.as_array().unwrap();
    let mut report = Report::default();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    for (i, case) in cases.iter().enumerate() {
        let parsed = io::sanitize(&case["raw"], None).unwrap();
        // The interface sends macros as plain JSON, without another repair.
        let sent = serde_json::from_str(&serde_json::to_string(&parsed.mac).unwrap()).unwrap();
        assert_eq!(parsed.mac, sent);
        let mac = parsed.mac;
        report.check(format!("#{i} warnings"), &json!(parsed.warnings), &case["warnings"]);
        let complete = !case["sane"].is_null();
        if complete {
            // MonoMacro 1 does not know owners: its operations go to the main script.
            let mut want = case["sane"].clone();
            let entry = want["entry"]["id"].clone();
            for o in want["operations"].as_array_mut().unwrap() {
                o["owner"] = entry.clone();
            }
            if !report.check(format!("#{i} macro"), &plain(&json!(mac)), &plain(&want)) {
                continue;
            }
            assert_eq!(serde_json::to_string(&mac).unwrap(), want.to_string(), "key order of #{i}");
            let issues: Vec<Json> = validate::errors(&mac).into_iter().map(|x| json!([x.node_id, x.message])).collect();
            let want: Vec<&Json> = case["issues"].as_array().unwrap().iter().collect();
            // The editor also lists problems of scripts that are never called; those do not block a run.
            let blocked = want.iter().any(|w| issues.contains(w));
            assert_eq!(issues.is_empty(), !blocked, "#{i} {issues:?} {want:?}");
            for issue in &issues {
                assert!(want.contains(&issue), "#{i} unexpected issue {issue} not in {want:?}");
            }
        }

        let mut host = VirtualHost {
            random: case["rng"].as_array().unwrap().iter().filter_map(Json::as_f64).collect(),
            pixel: Box::new(|x, y| if (x * 7 + y * 13).rem_euclid(3) == 0 { [255; 3] } else { [16, 32, 48] }),
            stop_after: case["stopAt"].as_u64().unwrap() as usize,
            ..Default::default()
        };
        let mut result = json!(run(&mac, &mut host));
        if !complete {
            result.as_object_mut().unwrap().remove("failedNodeId");
        }
        *seen.entry(result["status"].as_str().unwrap().into()).or_default() += 1;
        let same = report.check(format!("#{i} ops"), &json!(host.ops), &case["ops"])
            && (!complete || report.check(format!("#{i} events"), &json!(host.events), &case["events"]));
        if same {
            // The old engine reported rounding errors of its clock.
            let mut want = case["result"].clone();
            want["durationMs"] = json!(want["durationMs"].as_f64().unwrap().round());
            report.check(format!("#{i} result"), &plain(&result), &plain(&want));
        }
    }
    println!("{seen:?}");
    report.finish(cases.len());
}

#[test]
fn recorder() {
    let data = fixture("recorder");
    let cases = data.as_array().unwrap();
    let mut report = Report::default();
    for (i, case) in cases.iter().enumerate() {
        let mut recorder = Recorder::default();
        let mut steps = vec![];
        for e in case["events"].as_array().unwrap() {
            let n = |key: &str| e[key].as_i64().unwrap() as i32;
            let time = e["time"].as_u64().unwrap();
            let down = e["down"] == true;
            let raw = match e["type"].as_str().unwrap() {
                "tick" => {
                    steps.extend(recorder.tick(time));
                    continue;
                }
                "move" => Raw::Move { x: n("x"), y: n("y") },
                "wheel" => Raw::Wheel { delta: n("delta") },
                "key" => Raw::Key { vk: n("vk") as u16, down },
                _ => {
                    let button = match e["button"].as_str().unwrap() {
                        "right" => Button::Right,
                        "middle" => Button::Middle,
                        _ => Button::Left,
                    };
                    Raw::Button { button, down, x: n("x"), y: n("y") }
                }
            };
            steps.extend(recorder.feed(raw, time));
        }
        steps.extend(recorder.finish(case["cutoff"].as_u64()));
        report.check(format!("#{i}"), &json!(steps), &case["steps"]);
    }
    report.finish(cases.len());
}
