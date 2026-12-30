//! Steps for recognition models. The recognition itself is in `crates/vision`,
//! which knows nothing about macros.

use crate::files::{explain, size_text, store};
use crate::guard::{display, Guard, Leaf};
use crate::{one, Cancel, Modules};
use monomacro_core::access::Level;
use monomacro_core::actions::LogLevel;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::{Log, Part, Reply, Vision};
use monomacro_core::picture::Picture;
use monomacro_vision::{DetectOptions, Detection, Error, Model, Rect, Report, Settings, Sizes, View};
use serde_json::json;
use std::collections::{hash_map::Entry, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Open models of a run.
const MAX_MODELS: usize = 20;
/// Larger ones are not written.
const MAX_FILE: u64 = 600 * 1024 * 1024;
/// Time between two progress lines in the log.
const PROGRESS: Duration = Duration::from_secs(2);

/// The models of a run by name. `None` while a step changes the model.
#[derive(Default)]
pub struct Models {
    open: parking_lot::Mutex<HashMap<String, Option<Arc<Model>>>>,
    changed: parking_lot::Condvar,
}

impl Models {
    /// Waits while another task changes the model.
    fn with<T>(&self, name: &str, cancel: &Cancel, work: impl FnOnce(&mut HashMap<String, Option<Arc<Model>>>, Arc<Model>) -> T) -> Result<T, Fault> {
        let mut open = self.open.lock();
        loop {
            let found = open.get(name).ok_or_else(|| unknown(name))?.clone();
            if let Some(model) = found {
                return Ok(work(&mut open, model));
            }
            if cancel.stopped() {
                return Err(Fault::Stopped);
            }
            self.changed.wait_for(&mut open, Duration::from_millis(50));
        }
    }

    fn get(&self, name: &str, cancel: &Cancel) -> Result<Arc<Model>, Fault> {
        self.with(name, cancel, |_, model| model)
    }

    fn room(&self, name: &str) -> Result<(), String> {
        let open = self.open.lock();
        if open.len() >= MAX_MODELS && !open.contains_key(name) {
            return Err(format!("More than {MAX_MODELS} models are open. Close some that are no longer needed."));
        }
        Ok(())
    }

    fn put(&self, name: &str, model: Arc<Model>) {
        self.open.lock().insert(name.into(), Some(model));
        self.changed.notify_all();
    }

    /// Takes a model out to change it.
    fn lend(self: &Arc<Self>, name: &str, cancel: &Cancel) -> Result<Lent, Fault> {
        let model = self.with(name, cancel, |open, model| {
            open.insert(name.into(), None);
            model
        })?;
        Ok(Lent { models: self.clone(), name: name.into(), model: Some(model) })
    }
}

/// Goes back when dropped, also when the task that needed it was stopped.
struct Lent {
    models: Arc<Models>,
    name: String,
    model: Option<Arc<Model>>,
}

impl Drop for Lent {
    fn drop(&mut self) {
        match self.model.take() {
            // After a crash it may be broken.
            Some(model) if !std::thread::panicking() => self.models.put(&self.name, model),
            _ => {
                self.models.open.lock().remove(&self.name);
                self.models.changed.notify_all();
            }
        }
    }
}

fn unknown(name: &str) -> String {
    format!("There is no model \"{name}\". Create or open it first.")
}

fn view(picture: &Picture) -> Result<View<'_>, Error> {
    View::new(picture.width, picture.height, &picture.rgba)
}

fn rect(p: Part) -> Rect {
    Rect { x: p.x, y: p.y, width: p.width, height: p.height }
}

impl Modules {
    pub(crate) fn vision(&mut self, name: &str, step: &Vision, images: &[Arc<Picture>], log: Log) -> Result<Reply, Fault> {
        let dry = self.dry;
        match step {
            Vision::Create { flexible } => {
                self.models.room(name)?;
                let sizes = if *flexible { Sizes::Flexible } else { Sizes::Same };
                match self.models.open.lock().entry(name.into()) {
                    Entry::Occupied(_) => return Err(format!("There is already a model \"{name}\". Close it first.").into()),
                    Entry::Vacant(place) => _ = place.insert(Some(Arc::new(Model::new(Settings { sizes })))),
                }
                Ok(Reply::new(format!("Created the model \"{name}\"")))
            }
            Vision::Add { label, part, surroundings } => {
                let (image, label, area, surroundings) = (one(images)?, label.clone(), part.map(rect), *surroundings);
                let what = label.clone().map_or("background".to_owned(), |l| format!("\"{l}\""));
                let (added, count) = self.change(name, log, move |model, _, _| {
                    let view = view(&image)?;
                    let added = match &label {
                        Some(label) => model.add_object(view, label, area, surroundings)?,
                        None => model.add_background(view)?,
                    };
                    Ok((added, model.info().images))
                })?;
                Ok(Reply::new(if added { format!("Added {what} to \"{name}\", which has {count} image(s) now") } else { format!("\"{name}\" already has this {what}") }))
            }
            Vision::Train if dry => {
                self.models.get(name, &self.cancel)?;
                Ok(Reply::new(format!("Dry run: skipped training \"{name}\"")))
            }
            Vision::Train => {
                let shown = name.to_owned();
                let report = self.change(name, log, move |model, stopped, log| {
                    let last = Mutex::new(Instant::now());
                    let report = model.train(&|p| {
                        if let Ok(mut last) = last.try_lock() {
                            if last.elapsed() >= PROGRESS {
                                *last = Instant::now();
                                log(LogLevel::Info, format!("Training \"{shown}\": {:.0}%, {}", p.fraction * 100.0, p.stage.to_lowercase()));
                            }
                        }
                        !stopped()
                    })?;
                    for warning in &report.warnings {
                        log(LogLevel::Warn, warning.clone());
                    }
                    Ok(report)
                })?;
                let text = serde_json::to_string(&report).map_err(|e| e.to_string())?;
                Ok(Reply::new(trained(name, &report)).with("result", text.as_str().into()))
            }
            Vision::Save { path, with_images, overwrite } => {
                let (model, path, with_images, overwrite, name) = (self.models.get(name, &self.cancel)?, path.clone(), *with_images, *overwrite, name.to_owned());
                self.apart(move |guard, cancel| {
                    let to = guard.locate(&path, if overwrite { Level::Full } else { Level::Write }, Leaf::Entry)?.named;
                    if dry {
                        return Ok(Reply::new(format!("Dry run: skipped saving \"{name}\" to {}", display(&to))));
                    }
                    if !overwrite && to.exists() {
                        return Err(format!("{} already exists.", display(&to)));
                    }
                    let bytes = model.to_bytes(with_images).map_err(|e| e.to_string())?;
                    if let Some(folder) = to.parent().filter(|f| !f.exists()) {
                        std::fs::create_dir_all(folder).map_err(|e| explain("create", folder, &e))?;
                    }
                    store(&to, &bytes, overwrite, cancel)?;
                    Ok(Reply::new(format!("Saved \"{name}\" ({}) to {}", size_text(bytes.len() as u64), display(&to))))
                })
            }
            Vision::Load { path } => {
                self.models.room(name)?;
                let path = path.clone();
                let (model, from) = self.apart(move |guard, _| load(guard, &path, dry))?;
                let message = match &model {
                    Some(m) => format!("Opened \"{name}\" from {from}: {}", m.info().labels.join(", ")),
                    None => format!("Dry run: {from} does not exist yet"),
                };
                self.models.put(name, Arc::new(model.unwrap_or_else(|| Model::new(Settings::default()))));
                Ok(Reply::new(message))
            }
            Vision::Detect { part, labels, confidence, limit, offset } => {
                let (model, image) = (self.models.get(name, &self.cancel)?, one(images)?);
                if dry && !model.info().trained {
                    return Ok(results(&[], *offset, format!("Dry run: \"{name}\" is not trained, so nothing was recognized")));
                }
                let options = DetectOptions { region: part.map(rect), min_confidence: *confidence, labels: labels.clone(), limit: *limit };
                let found = self.apart(move |_, cancel| view(&image).and_then(|v| model.detect(v, &options, &|| !cancel.stopped())).map_err(|e| e.to_string()))?;
                let message = message(&found, *offset);
                Ok(results(&found, *offset, message))
            }
            Vision::Info => {
                let text = serde_json::to_string(&self.models.get(name, &self.cancel)?.info()).map_err(|e| e.to_string())?;
                Ok(Reply::default().with("result", text.as_str().into()))
            }
            Vision::Close => {
                self.models.with(name, &self.cancel, |open, _| open.remove(name))?;
                Ok(Reply::new(format!("Closed the model \"{name}\"")))
            }
        }
    }

    /// Changes a model on another thread. Its last arguments tell whether to stop and write to the log.
    fn change<T: Send + 'static>(
        &mut self,
        name: &str,
        log: Log,
        job: impl FnOnce(&mut Model, &(dyn Fn() -> bool + Sync), &(dyn Fn(LogLevel, String) + Sync)) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, Fault> {
        // Moved, not copied: training images can be large. After a failure it is as it was.
        let mut lent = self.models.lend(name, &self.cancel)?;
        self.apart_logged(log, move |_, cancel, log| {
            let model = lent.model.as_mut().ok_or("The model is gone.")?;
            job(Arc::make_mut(model), &|| cancel.stopped(), log).map_err(|e| e.to_string())
        })
    }
}

/// In a dry run the file may not exist, because the step that writes it was skipped.
fn load(guard: &Guard, path: &str, dry: bool) -> Result<(Option<Model>, String), String> {
    let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
    let shown = display(&path).to_string();
    if dry && !path.exists() {
        return Ok((None, shown));
    }
    if let Err(e) = std::fs::metadata(&path) {
        if e.kind() == std::io::ErrorKind::NotFound {
            return Err(format!("There is no model file {shown} yet. Create one first with \"Save recognition model\"."));
        }
    }
    let failed = |e: std::io::Error| explain("read", &path, &e);
    let size = std::fs::metadata(&path).map_err(failed)?.len();
    if size > MAX_FILE {
        return Err(format!("{shown} is too large for a model ({}).", size_text(size)));
    }
    let model = Model::from_bytes(&std::fs::read(&path).map_err(failed)?).map_err(|e| format!("{shown}: {e}"))?;
    Ok((Some(model), shown))
}

fn trained(name: &str, report: &Report) -> String {
    let percent = |n: Option<f32>| n.map_or("?".into(), |n| format!("{:.0}%", n * 100.0));
    let classes: Vec<String> = report
        .classes
        .iter()
        .take(10)
        .map(|c| match c.recall {
            Some(_) => format!("{} ({} found, {} of the results right)", c.label, percent(c.recall), percent(c.precision)),
            None => format!("{} (not checked)", c.label),
        })
        .collect();
    let more = report.classes.len().saturating_sub(10);
    format!("Trained \"{name}\" in {:.1} s: {}{}", report.seconds, classes.join(", "), if more > 0 { format!(" and {more} more") } else { String::new() })
}

/// Center with the offset of the step.
fn center(d: &Detection, offset: (i32, i32)) -> (i64, i64) {
    let middle = |start: u32, size: u32, offset: i32| i64::from(start) + i64::from(size / 2) + i64::from(offset);
    (middle(d.x, d.width, offset.0), middle(d.y, d.height, offset.1))
}

fn message(found: &[Detection], offset: (i32, i32)) -> String {
    if found.is_empty() {
        return "Recognized nothing".into();
    }
    let show = |d: &Detection| {
        let (x, y) = center(d, offset);
        format!("{} {:.0}% at ({x}, {y})", d.label, d.confidence * 100.0)
    };
    let list: Vec<String> = found.iter().take(5).map(show).collect();
    format!("Recognized {}: {}{}", found.len(), list.join(", "), if found.len() > 5 { ", …" } else { "" })
}

fn results(found: &[Detection], offset: (i32, i32), message: String) -> Reply {
    let round = |c: f32| (f64::from(c) * 1000.0).round() / 1000.0;
    let list: Vec<_> = found
        .iter()
        .map(|d| {
            let (x, y) = center(d, offset);
            json!({
                "label": d.label, "confidence": round(d.confidence),
                "x": i64::from(d.x) + i64::from(offset.0), "y": i64::from(d.y) + i64::from(offset.1), "width": d.width, "height": d.height,
                "centerX": x, "centerY": y
            })
        })
        .collect();
    let best = found.first();
    let (x, y) = best.map_or((0, 0), |d| center(d, offset));
    Reply::new(message)
        .with("result", json!(list).to_string().as_str().into())
        .with("count", Value::Num(found.len() as f64))
        .with("best", best.map_or("", |d| &d.label).into())
        .with("bestConfidence", Value::Num(best.map_or(0.0, |d| round(d.confidence))))
        .with("bestX", Value::Num(x as f64))
        .with("bestY", Value::Num(y as f64))
}
