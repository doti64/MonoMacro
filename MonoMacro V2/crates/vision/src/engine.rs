//! What a recognition method has to provide. To add one, implement [`Engine`]
//! and [`Detector`] and list the engine in [`ENGINES`]. Model files name their
//! engine and its version, so files of older engines stay readable.

use crate::{Dataset, DetectOptions, Detection, KeepGoing, OnProgress, Result, Settings, View};
use serde::{Deserialize, Serialize};

pub trait Engine: Sync {
    /// Stored in model files, never changes.
    fn id(&self) -> &'static str;
    /// Raised when trained data of older versions cannot be used unchanged.
    fn version(&self) -> u32;
    fn train(&self, data: &Dataset, settings: &Settings, progress: OnProgress) -> Result<(Box<dyn Detector>, Report)>;
    /// Reads what [`Detector::save`] wrote. The bytes may come from anyone.
    fn load(&self, version: u32, bytes: &[u8]) -> Result<Box<dyn Detector>>;
}

pub trait Detector: Send + Sync {
    fn labels(&self) -> Vec<&str>;
    /// `options` were checked by [`crate::Model`]. Best results first.
    fn detect(&self, image: View, options: &DetectOptions, go: KeepGoing) -> Result<Vec<Detection>>;
    fn save(&self) -> Vec<u8>;
}

/// The first one is used for new models.
pub static ENGINES: &[&dyn Engine] = &[&crate::channels::Channels];

pub fn find(id: &str) -> Option<&'static dyn Engine> {
    ENGINES.iter().copied().find(|e| e.id() == id)
}

/// Result of a training.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub classes: Vec<ClassReport>,
    /// Problems with the training images.
    pub warnings: Vec<String>,
    pub seconds: f32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassReport {
    pub label: String,
    pub samples: usize,
    /// Share of the objects that were found in images that were left out of a
    /// trial training. `None` if there are too few images to tell.
    pub recall: Option<f32>,
    /// Share of the results that were right.
    pub precision: Option<f32>,
}
