//! Labelled training images.

use crate::{Error, Rect, Result, View};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder, ImageFormat};
use serde::{Deserialize, Serialize};

pub const MAX_LABELS: usize = 100;
pub const MAX_SAMPLES: usize = 2000;
/// All training images of a model together, compressed.
pub const MAX_BYTES: usize = 512 * 1024 * 1024;
/// Smallest object.
pub const MIN_SIDE: u32 = 8;
const MAX_PIXELS: u64 = 64 * 1024 * 1024;
const MAX_LABEL: usize = 60;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Object {
    pub label: String,
    pub area: Rect,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sample {
    pub width: u32,
    pub height: u32,
    pub objects: Vec<Object>,
    /// The image shows one object and nothing else.
    pub cutout: bool,
    /// Everything outside of the objects is an example of what not to find.
    pub surroundings: bool,
    /// Finds images that were added twice.
    pub checksum: u32,
    #[serde(skip)]
    pub png: Vec<u8>,
}

impl Sample {
    pub fn decode(&self) -> Result<image::RgbaImage> {
        let image = image::load_from_memory_with_format(&self.png, ImageFormat::Png).map_err(|e| Error::Failed(format!("A training image is damaged: {e}.")))?;
        if (image.width(), image.height()) != (self.width, self.height) {
            return Err("A training image is damaged: it has a different size.".into());
        }
        Ok(image.into_rgba8())
    }

    /// For samples from files.
    pub(crate) fn check(&self) -> Result<()> {
        let pixels = u64::from(self.width) * u64::from(self.height);
        let cutout = !self.cutout || matches!(&self.objects[..], [o] if (o.area.width, o.area.height) == (self.width, self.height));
        let objects = self.objects.iter().all(|o| o.area.inside(self.width, self.height) && o.area.width.min(o.area.height) >= MIN_SIDE && check_label(&o.label).as_ref() == Ok(&o.label));
        if pixels == 0 || pixels > MAX_PIXELS || !cutout || !objects {
            return Err("The training images of this model are damaged.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default)]
pub struct Dataset {
    pub samples: Vec<Sample>,
}

fn check_label(label: &str) -> Result<String> {
    let label = label.trim();
    if label.is_empty() {
        return Err("Enter a label.".into());
    }
    if label.chars().count() > MAX_LABEL || label.chars().any(char::is_control) {
        return Err(Error::Failed(format!("A label can have at most {MAX_LABEL} characters in one line.")));
    }
    Ok(label.into())
}

impl Dataset {
    /// In the order in which they were first used.
    pub fn labels(&self) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for object in self.samples.iter().flat_map(|s| &s.objects) {
            if !out.contains(&object.label.as_str()) {
                out.push(&object.label);
            }
        }
        out
    }

    pub fn count(&self, label: &str) -> usize {
        self.samples.iter().flat_map(|s| &s.objects).filter(|o| o.label == label).count()
    }

    pub fn bytes(&self) -> usize {
        self.samples.iter().map(|s| s.png.len()).sum()
    }

    /// Adds an object. Without an area the whole image shows it. Several
    /// objects of the same image are kept together. False if it was there already.
    pub fn add_object(&mut self, image: View, label: &str, area: Option<Rect>, surroundings: bool) -> Result<bool> {
        let mut label = check_label(label)?;
        // "Coin" and "coin" are the same.
        match self.labels().iter().find(|l| l.to_lowercase() == label.to_lowercase()) {
            Some(known) => label = known.to_string(),
            None if self.labels().len() >= MAX_LABELS => return Err(Error::Failed(format!("A model can have at most {MAX_LABELS} labels."))),
            None => {}
        }
        let whole = Rect { x: 0, y: 0, width: image.width, height: image.height };
        let cutout = area.is_none_or(|a| a == whole);
        let area = area.unwrap_or(whole);
        if !area.inside(image.width, image.height) {
            return Err(Error::Failed(format!("The object at ({}, {}) with {} × {} pixels is not inside the image, which has {} × {}.", area.x, area.y, area.width, area.height, image.width, image.height)));
        }
        if area.width.min(area.height) < MIN_SIDE {
            return Err(Error::Failed(format!("Objects need at least {MIN_SIDE} × {MIN_SIDE} pixels.")));
        }
        let object = Object { label, area };
        let checksum = crc32fast::hash(image.rgba);
        if let Some(known) = self.find(&image, checksum) {
            if known.cutout || cutout {
                return match known.objects.first() {
                    Some(o) if known.cutout && cutout && o.label == object.label => Ok(false),
                    Some(o) if known.cutout => Err(Error::Failed(format!("This image is already labelled as \"{}\".", o.label))),
                    _ => Err("This image already shows other objects or the background.".into()),
                };
            }
            known.surroundings |= surroundings;
            let same = |o: &&Object| o.area == object.area;
            return match known.objects.iter().find(same) {
                Some(o) if o.label != object.label => Err(Error::Failed(format!("This area is already labelled as \"{}\".", o.label))),
                Some(_) => Ok(false),
                None => {
                    known.objects.push(object);
                    Ok(true)
                }
            };
        }
        self.push(image, vec![object], cutout, surroundings && !cutout, checksum)?;
        Ok(true)
    }

    /// Adds an image without any of the objects.
    pub fn add_background(&mut self, image: View) -> Result<bool> {
        let checksum = crc32fast::hash(image.rgba);
        match self.find(&image, checksum) {
            Some(known) if known.objects.is_empty() => Ok(false),
            Some(_) => Err("This image already shows an object.".into()),
            None => self.push(image, Vec::new(), false, true, checksum).map(|_| true),
        }
    }

    fn find(&mut self, image: &View, checksum: u32) -> Option<&mut Sample> {
        self.samples.iter_mut().find(|s| s.checksum == checksum && (s.width, s.height) == (image.width, image.height))
    }

    fn push(&mut self, image: View, objects: Vec<Object>, cutout: bool, surroundings: bool, checksum: u32) -> Result<()> {
        if self.samples.len() >= MAX_SAMPLES {
            return Err(Error::Failed(format!("A model can have at most {MAX_SAMPLES} training images.")));
        }
        if u64::from(image.width) * u64::from(image.height) > MAX_PIXELS {
            return Err("The image is too large.".into());
        }
        let mut png = Vec::new();
        PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::Adaptive)
            .write_image(image.rgba, image.width, image.height, ExtendedColorType::Rgba8)
            .map_err(|e| Error::Failed(format!("The image cannot be stored: {e}.")))?;
        if self.bytes() + png.len() > MAX_BYTES {
            return Err(Error::Failed(format!("The training images of a model can have at most {} MB.", MAX_BYTES >> 20)));
        }
        self.samples.push(Sample { width: image.width, height: image.height, objects, cutout, surroundings, checksum, png });
        Ok(())
    }
}
