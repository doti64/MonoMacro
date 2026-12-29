//! A model: training images, settings and the trained detector.

use crate::engine::{self, Detector, Engine, Report};
use crate::{Dataset, DetectOptions, Detection, Error, KeepGoing, OnProgress, Rect, Result, View, MIN_SIDE};
use serde::{Deserialize, Serialize};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// Which object sizes to look for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sizes {
    /// As in the training images. Fast, for buttons and icons.
    #[default]
    Same,
    /// From half to double. Several times slower.
    Flexible,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    pub sizes: Sizes,
}

#[derive(Clone)]
pub(crate) struct Trained {
    pub engine: &'static dyn Engine,
    pub detector: Arc<dyn Detector>,
    pub report: Report,
    /// Seconds since 1970.
    pub time: u64,
}

#[derive(Clone)]
pub struct Model {
    pub(crate) settings: Settings,
    pub(crate) data: Dataset,
    /// Counts the trainings.
    pub(crate) revision: u32,
    pub(crate) trained: Option<Trained>,
    /// The images changed since the last training.
    pub(crate) changed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub trained: bool,
    pub revision: u32,
    /// What the detector knows, or the labels of the images before the first training.
    pub labels: Vec<String>,
    /// There are images that the detector does not know yet.
    pub needs_training: bool,
    pub images: usize,
    pub engine: Option<String>,
    /// Seconds since 1970.
    pub trained_at: Option<u64>,
    pub sizes: Sizes,
    pub report: Option<Report>,
}

/// A mistake in an engine must not take the caller down.
fn guarded<T>(job: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(job)).unwrap_or_else(|_| Err("The recognition failed unexpectedly.".into()))
}

impl Model {
    pub fn new(settings: Settings) -> Model {
        Model { settings, data: Dataset::default(), revision: 0, trained: None, changed: false }
    }

    pub fn data(&self) -> &Dataset {
        &self.data
    }

    pub fn info(&self) -> Info {
        let labels = match &self.trained {
            Some(t) => t.detector.labels(),
            None => self.data.labels(),
        };
        Info {
            trained: self.trained.is_some(),
            revision: self.revision,
            labels: labels.into_iter().map(str::to_owned).collect(),
            needs_training: self.changed,
            images: self.data.samples.len(),
            engine: self.trained.as_ref().map(|t| format!("{} {}", t.engine.id(), t.engine.version())),
            trained_at: self.trained.as_ref().map(|t| t.time),
            sizes: self.settings.sizes,
            report: self.trained.as_ref().map(|t| t.report.clone()),
        }
    }

    /// See [`Dataset::add_object`].
    pub fn add_object(&mut self, image: View, label: &str, area: Option<Rect>, surroundings: bool) -> Result<bool> {
        let added = self.data.add_object(image, label, area, surroundings)?;
        self.changed |= added;
        Ok(added)
    }

    pub fn add_background(&mut self, image: View) -> Result<bool> {
        let added = self.data.add_background(image)?;
        self.changed |= added;
        Ok(added)
    }

    /// Trains from all images. If it fails or is cancelled, the model keeps its previous detector.
    pub fn train(&mut self, progress: OnProgress) -> Result<Report> {
        if self.data.labels().is_empty() {
            return Err("The model has no labelled training images.".into());
        }
        let start = std::time::Instant::now();
        let engine = engine::ENGINES[0];
        let (detector, mut report) = guarded(|| engine.train(&self.data, &self.settings, progress))?;
        report.seconds = start.elapsed().as_secs_f32();
        let time = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        self.trained = Some(Trained { engine, detector: detector.into(), report: report.clone(), time });
        self.revision = self.revision.saturating_add(1);
        self.changed = false;
        Ok(report)
    }

    /// Finds the trained objects, most confident first.
    pub fn detect(&self, image: View, options: &DetectOptions, go: KeepGoing) -> Result<Vec<Detection>> {
        let trained = self.trained.as_ref().ok_or("The model has to be trained first.")?;
        let known = trained.detector.labels();
        let mut options = options.clone();
        for label in &mut options.labels {
            let wanted = label.trim().to_lowercase();
            let Some(found) = known.iter().find(|k| k.to_lowercase() == wanted) else {
                return Err(Error::Failed(format!("The model does not know the label \"{label}\". It knows {}.", known.join(", "))));
            };
            *label = found.to_string();
        }
        if !(0.0..=1.0).contains(&options.min_confidence) {
            return Err("The confidence must be between 0 and 1.".into());
        }
        if let Some(region) = options.region {
            if !region.inside(image.width, image.height) {
                return Err(Error::Failed(format!("The search area is not inside the image, which has {} × {} pixels.", image.width, image.height)));
            }
            if region.width.min(region.height) < MIN_SIDE {
                return Err(Error::Failed(format!("The search area needs at least {MIN_SIDE} × {MIN_SIDE} pixels.")));
            }
        }
        guarded(|| trained.detector.detect(image, &options, go))
    }
}
