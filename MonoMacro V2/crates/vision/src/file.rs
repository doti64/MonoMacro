//! Model files:
//!
//! | Bytes | Content |
//! | --- | --- |
//! | 8 | `MMVISION` |
//! | 4 | Version of this format |
//! | 4 | Length of the header |
//! | … | Header, JSON |
//! | … | Data of the detector, then the training images as PNG |
//! | 4 | CRC-32 of everything before |
//!
//! Numbers are little endian. Files may come from anyone, so all lengths are
//! checked before they are used.

use crate::dataset::{Sample, MAX_BYTES, MAX_LABELS, MAX_SAMPLES};
use crate::engine::{self, Report};
use crate::model::{Model, Settings, Trained};
use crate::{Dataset, Error, Result};
use serde::{Deserialize, Serialize};

/// Newest format that this version writes and reads.
pub const FORMAT: u32 = 1;
const MAGIC: &[u8; 8] = b"MMVISION";
const PREFIX: usize = 16;

#[derive(Serialize, Deserialize)]
struct Header {
    settings: Settings,
    revision: u32,
    changed: bool,
    detector: Option<DetectorHeader>,
    samples: Vec<SampleHeader>,
}

#[derive(Serialize, Deserialize)]
struct DetectorHeader {
    engine: String,
    version: u32,
    time: u64,
    report: Report,
    length: usize,
}

#[derive(Serialize, Deserialize)]
struct SampleHeader {
    #[serde(flatten)]
    sample: Sample,
    length: usize,
}

impl Model {
    /// Without the training images the file is small, but the model cannot be trained further.
    pub fn to_bytes(&self, with_images: bool) -> Result<Vec<u8>> {
        if !with_images && self.trained.is_none() {
            return Err("The model is not trained yet, so it can only be saved with its training images.".into());
        }
        let samples = if with_images { &self.data.samples[..] } else { &[] };
        let detector = self.trained.as_ref().map(|t| (t, t.detector.save()));
        let header = Header {
            settings: self.settings.clone(),
            revision: self.revision,
            changed: self.changed && with_images,
            detector: detector.as_ref().map(|(t, data)| DetectorHeader { engine: t.engine.id().into(), version: t.engine.version(), time: t.time, report: t.report.clone(), length: data.len() }),
            samples: samples.iter().map(|s| SampleHeader { sample: Sample { png: Vec::new(), ..s.clone() }, length: s.png.len() }).collect(),
        };
        let header = serde_json::to_vec(&header).map_err(|e| Error::Failed(e.to_string()))?;
        let mut out = Vec::with_capacity(PREFIX + header.len() + samples.iter().map(|s| s.png.len()).sum::<usize>() + 4);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&FORMAT.to_le_bytes());
        out.extend_from_slice(&(header.len() as u32).to_le_bytes());
        out.extend_from_slice(&header);
        if let Some((_, data)) = &detector {
            out.extend_from_slice(data);
        }
        for sample in samples {
            out.extend_from_slice(&sample.png);
        }
        let checksum = crc32fast::hash(&out);
        out.extend_from_slice(&checksum.to_le_bytes());
        Ok(out)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Model> {
        let damaged = || Error::from("The model file is damaged or incomplete.");
        let number = |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
        if !bytes.starts_with(MAGIC) {
            return Err("This is not a recognition model of MonoMacro.".into());
        }
        // Before the checksum: a newer format may have another one.
        match number(8) {
            Some(FORMAT) => {}
            Some(v) if v > FORMAT => return Err(Error::Failed(format!("The model was saved by a newer version of MonoMacro (format {v}, this version reads up to {FORMAT})."))),
            _ => return Err(damaged()),
        }
        let end = bytes.len().checked_sub(4).filter(|end| *end >= PREFIX).ok_or_else(damaged)?;
        if number(end) != Some(crc32fast::hash(&bytes[..end])) {
            return Err(damaged());
        }
        let mut rest = &bytes[PREFIX..end];
        let mut take = |length: usize| {
            let (part, after) = rest.split_at_checked(length)?;
            rest = after;
            Some(part)
        };
        let header = take(number(12).ok_or_else(damaged)? as usize).ok_or_else(damaged)?;
        let header: Header = serde_json::from_slice(header).map_err(|e| Error::Failed(format!("The model file is damaged: {e}.")))?;
        let trained = match header.detector {
            None => None,
            Some(d) => {
                let data = take(d.length).ok_or_else(damaged)?;
                let newer = || Error::Failed(format!("The model uses the recognition method \"{}\" {}, which this version of MonoMacro does not know.", d.engine, d.version));
                let engine = engine::find(&d.engine).filter(|e| d.version <= e.version()).ok_or_else(newer)?;
                Some(Trained { engine, detector: engine.load(d.version, data)?.into(), report: d.report, time: d.time })
            }
        };
        if header.samples.len() > MAX_SAMPLES {
            return Err(damaged());
        }
        let mut data = Dataset::default();
        for SampleHeader { mut sample, length } in header.samples {
            sample.check()?;
            sample.png = take(length).ok_or_else(damaged)?.to_vec();
            data.samples.push(sample);
        }
        if data.labels().len() > MAX_LABELS || data.bytes() > MAX_BYTES || !rest.is_empty() {
            return Err(damaged());
        }
        Ok(Model { settings: header.settings, data, revision: header.revision, trained, changed: header.changed })
    }
}
