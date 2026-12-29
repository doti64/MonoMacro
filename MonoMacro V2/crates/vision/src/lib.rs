//! Trainable object recognition for screenshots.
//!
//! This crate is independent of MonoMacro: it takes pixels and returns labels,
//! confidences and boxes. A [`Model`] holds labelled training images and, once
//! trained, a detector. How detectors work is up to an [`engine::Engine`]; the
//! only one so far is [`channels`]. Everything runs on this computer's
//! processor, and training is repeatable: the same images give the same model.
//!
//! ```no_run
//! use monomacro_vision::{DetectOptions, Model, Rect, View};
//! # fn main() -> Result<(), monomacro_vision::Error> {
//! # let (width, height, rgba) = (1, 1, vec![0; 4]);
//! let screenshot = View::new(width, height, &rgba)?;
//! let mut model = Model::new(Default::default());
//! model.add_object(screenshot, "coin", Some(Rect { x: 10, y: 20, width: 32, height: 32 }), true)?;
//! let report = model.train(&|progress| { println!("{:.0}%", progress.fraction * 100.0); true })?;
//! let found = model.detect(screenshot, &DetectOptions::default(), &|| true)?;
//! # Ok(()) }
//! ```

pub mod channels;
mod dataset;
pub mod engine;
mod file;
mod model;

pub use dataset::{Dataset, Sample, MAX_LABELS, MAX_SAMPLES, MIN_SIDE};
pub use engine::{ClassReport, Report};
pub use file::FORMAT;
pub use model::{Info, Model, Settings, Sizes};

use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::OnceLock;

#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    /// The caller asked to stop.
    Cancelled,
    /// A readable reason.
    Failed(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::Cancelled => f.write_str("Cancelled."),
            Error::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Error::Failed(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Error::Failed(message.into())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Position in pixels from the top left corner.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub fn inside(&self, width: u32, height: u32) -> bool {
        let fits = |start: u32, size: u32, all: u32| size > 0 && start.checked_add(size).is_some_and(|end| end <= all);
        fits(self.x, self.width, width) && fits(self.y, self.height, height)
    }
}

/// An image of the caller: red, green, blue and alpha of each pixel.
#[derive(Clone, Copy)]
pub struct View<'a> {
    pub width: u32,
    pub height: u32,
    pub rgba: &'a [u8],
}

impl<'a> View<'a> {
    pub fn new(width: u32, height: u32, rgba: &'a [u8]) -> Result<View<'a>> {
        if width == 0 || height == 0 || rgba.len() as u64 != u64::from(width) * u64::from(height) * 4 {
            return Err("The image is empty or incomplete.".into());
        }
        Ok(View { width, height, rgba })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Detection {
    pub label: String,
    /// 0 to 1.
    pub confidence: f32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Default for [`DetectOptions::min_confidence`], and the one used for the shares
/// in a [`Report`]. Below it, wrong results become much more frequent.
pub const USUAL_CONFIDENCE: f32 = 0.8;

#[derive(Clone, Debug)]
pub struct DetectOptions {
    /// Part of the image to search. Results still refer to the whole image.
    pub region: Option<Rect>,
    pub min_confidence: f32,
    /// Only these labels; empty for all.
    pub labels: Vec<String>,
    pub limit: usize,
}

impl Default for DetectOptions {
    fn default() -> Self {
        DetectOptions { region: None, min_confidence: USUAL_CONFIDENCE, labels: Vec::new(), limit: 100 }
    }
}

#[derive(Clone, Debug)]
pub struct Progress {
    /// 0 to 1.
    pub fraction: f32,
    pub stage: &'static str,
}

/// Receives the progress. Returns false to cancel.
pub type OnProgress<'a> = &'a (dyn Fn(Progress) -> bool + Sync);
/// Returns false to cancel.
pub type KeepGoing<'a> = &'a (dyn Fn() -> bool + Sync);

/// Half of the processor, so that training does not slow down the computer.
pub(crate) fn pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).clamp(1, 8));
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("vision-{i}"))
            .build()
            .expect("the threads for image recognition can be started")
    })
}
