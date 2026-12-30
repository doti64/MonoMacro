//! The steps of the filesystem, networking, screen, color, Discord and recognition modules: their parameters,
//! checks and executable form. `crates/modules` carries them out. The
//! editor's descriptions are in `src/core/actions/` (files, network, screen, color, discord, vision).
//! The optional memory module has a file of its own, [`memory`].

pub mod memory;

use crate::actions::{action, field, int, ActionDef, Field, FieldKind, LogLevel};
use crate::expr::Value;
use crate::picture::MAX_PIXELS;
use crate::util::{flag, js_round, mask_webhooks, num, text, texts, truncate, Params};
use serde_json::{json, Value as Json};
use std::time::Duration;

/// Longest text that a step reads from a file, a response or a message.
pub const MAX_TEXT: usize = 4 * 1024 * 1024;

const METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE"];
const KINDS: &[&str] = &["any", "file", "folder"];
const CHANGES: &[&str] = &["any", "created", "modified", "deleted", "renamed"];

const PATH: Field = field("path", "Path", FieldKind::Text);
const FROM: Field = field("path", "From", FieldKind::Text);
const FOLDER: Field = field("path", "Folder", FieldKind::Text);
const TO: Field = field("to", "To", FieldKind::Text);
const OVERWRITE: Field = field("overwrite", "Replace existing file", FieldKind::Checkbox);
const PATTERN: Field = field("pattern", "Name filter", FieldKind::Text);
const RECURSIVE: Field = field("recursive", "Include subfolders", FieldKind::Checkbox);
const URL: Field = field("url", "Address", FieldKind::Text);
const QUERY: Field = field("query", "Query parameters", FieldKind::Text);
const HEADERS: Field = field("headers", "Headers", FieldKind::Text);
const CONNECTION: Field = field("connection", "Connection name", FieldKind::Text);
const FAIL_ON_STATUS: Field = field("failOnStatus", "Fail on error status", FieldKind::Checkbox);
const RETRIES: Field = int("retries", "Retries", 0.0, 10.0);
const TIMEOUT: Field = int("timeoutMs", "Timeout", 100.0, 3_600_000.0);
/// 0 = no limit.
const PATIENCE: Field = int("timeoutMs", "Wait at most", 0.0, 86_400_000.0);
pub(crate) const ON_ERROR: Field = field("onError", "If it fails", FieldKind::Select(&["stop", "continue"]));
pub(crate) const ERROR_TO: Field = field("errorTo", "Store error in", FieldKind::Output);
const IMAGE_RESULT: Field = field("result", "Store image in", FieldKind::ImageOutput);
const IMAGE: Field = field("image", "Image", FieldKind::Images(1));
const FORMATS: &[&str] = &["png", "jpeg", "webp", "bmp"];
const QUALITY: Field = int("quality", "Quality", 1.0, 100.0);
/// Widest and highest image.
const MAX_SIDE: f64 = 32_768.0;
const RESULT: Field = field("result", "Store result in", FieldKind::Output);
const STATUS: Field = field("status", "Store status code in", FieldKind::Output);
const COUNT: Field = field("count", "Store number in", FieldKind::Output);

const AREAS: &[&str] = &["full", "monitor", "region"];
const MONITOR: Field = int("monitor", "Monitor", 1.0, 64.0);
const SEARCH_IN: Field = field("area", "Search in", FieldKind::Select(AREAS));
/// In the coordinates of the mouse steps.
const SCREEN_LEFT: Field = int("x", "Left", -100_000.0, 100_000.0);
const SCREEN_TOP: Field = int("y", "Top", -100_000.0, 100_000.0);
const SCREEN_WIDTH: Field = int("width", "Width", 0.0, MAX_SIDE);
const SCREEN_HEIGHT: Field = int("height", "Height", 0.0, MAX_SIDE);
const COLOR: Field = field("color", "Color", FieldKind::Color);
const TOLERANCE: Field = int("tolerance", "Tolerance", 0.0, 100.0);
const SMALLEST: Field = int("smallest", "Smallest spot", 1.0, 1_000_000.0);
const POINT_X: Field = field("pointX", "Store X in", FieldKind::Output);
const POINT_Y: Field = field("pointY", "Store Y in", FieldKind::Output);

const PARTS: &[&str] = &["full", "region"];
const MODEL: Field = field("model", "Model name", FieldKind::Text);
const LEFT: Field = int("x", "Left", 0.0, MAX_SIDE);
const TOP: Field = int("y", "Top", 0.0, MAX_SIDE);
const WIDTH: Field = int("width", "Width", 1.0, MAX_SIDE);
const HEIGHT: Field = int("height", "Height", 1.0, MAX_SIDE);

pub(crate) static ACTIONS: &[ActionDef] = &[
    action("file.read", "Read file", &[PATH, RESULT, ON_ERROR, ERROR_TO]),
    action(
        "file.write",
        "Write file",
        &[PATH, field("text", "Text", FieldKind::Text), field("mode", "If the file exists", FieldKind::Select(&["create", "append", "overwrite"])), ON_ERROR, ERROR_TO],
    ),
    action("file.copy", "Copy file or folder", &[FROM, TO, OVERWRITE, ON_ERROR, ERROR_TO]),
    action("file.move", "Move or rename", &[FROM, TO, OVERWRITE, ON_ERROR, ERROR_TO]),
    action(
        "file.delete",
        "Delete file or folder",
        &[
            PATH,
            field("contents", "Delete folders with their contents", FieldKind::Checkbox),
            field("permanent", "Skip the recycle bin", FieldKind::Checkbox),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("file.mkdir", "Create folder", &[PATH, ON_ERROR, ERROR_TO]),
    action("file.exists", "Check if file exists", &[PATH, field("what", "Look for", FieldKind::Select(KINDS)), RESULT, ON_ERROR, ERROR_TO]),
    action(
        "file.list",
        "List folder",
        &[FOLDER, PATTERN, field("what", "List", FieldKind::Select(KINDS)), RECURSIVE, RESULT, COUNT, ON_ERROR, ERROR_TO],
    ),
    action("file.info", "Get file details", &[PATH, RESULT, ON_ERROR, ERROR_TO]),
    action(
        "file.watch",
        "Wait for folder change",
        &[FOLDER, PATTERN, field("change", "Change", FieldKind::Select(CHANGES)), RECURSIVE, PATIENCE, RESULT, ON_ERROR, ERROR_TO],
    ),
    action(
        "http.request",
        "HTTP request",
        &[
            field("method", "Method", FieldKind::Select(METHODS)),
            URL,
            QUERY,
            HEADERS,
            field("bodyType", "Body", FieldKind::Select(&["none", "json", "form", "text"])),
            field("body", "Body content", FieldKind::Text),
            TIMEOUT,
            RETRIES,
            FAIL_ON_STATUS,
            RESULT,
            STATUS,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "http.download",
        "Download file",
        &[URL, QUERY, HEADERS, field("path", "Save as", FieldKind::Text), OVERWRITE, int("maxMb", "Largest size", 1.0, 1_000_000.0), TIMEOUT, RETRIES, ON_ERROR, ERROR_TO],
    ),
    action(
        "http.upload",
        "Upload file",
        &[
            field("method", "Method", FieldKind::Select(&["POST", "PUT"])),
            URL,
            QUERY,
            HEADERS,
            field("path", "File", FieldKind::Text),
            field("format", "Send as", FieldKind::Select(&["form", "raw"])),
            field("field", "Form field", FieldKind::Text),
            TIMEOUT,
            FAIL_ON_STATUS,
            RESULT,
            STATUS,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("ws.open", "Open WebSocket", &[URL, HEADERS, CONNECTION, TIMEOUT, ON_ERROR, ERROR_TO]),
    action("ws.send", "Send WebSocket message", &[CONNECTION, field("text", "Message", FieldKind::Text), ON_ERROR, ERROR_TO]),
    action("ws.receive", "Wait for WebSocket message", &[CONNECTION, PATIENCE, RESULT, ON_ERROR, ERROR_TO]),
    action("ws.close", "Close WebSocket", &[CONNECTION, ON_ERROR, ERROR_TO]),
    action(
        "screen.capture",
        "Capture screen",
        &[
            field("area", "Area", FieldKind::Select(AREAS)),
            MONITOR,
            SCREEN_LEFT,
            SCREEN_TOP,
            SCREEN_WIDTH,
            SCREEN_HEIGHT,
            IMAGE_RESULT,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "image.resize",
        "Resize image",
        &[
            IMAGE,
            field("mode", "Size", FieldKind::Select(&["fit", "exact", "percent"])),
            int("width", "Width", 1.0, MAX_SIDE),
            int("height", "Height", 1.0, MAX_SIDE),
            int("percent", "Percent", 1.0, 1000.0),
            IMAGE_RESULT,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "image.save",
        "Save image",
        &[IMAGE, field("path", "Save as", FieldKind::Text), field("format", "Format", FieldKind::Select(&["auto", "png", "jpeg", "webp", "bmp"])), QUALITY, OVERWRITE, ON_ERROR, ERROR_TO],
    ),
    action("image.load", "Open image", &[PATH, IMAGE_RESULT, ON_ERROR, ERROR_TO]),
    action(
        "discord.send",
        "Send Discord message",
        &[
            field("webhook", "Webhook", FieldKind::Webhook),
            field("content", "Message", FieldKind::Text),
            field("images", "Images", FieldKind::Images(MAX_ATTACHMENTS)),
            field("imageFormat", "Image format", FieldKind::Select(&["png", "jpeg", "webp"])),
            QUALITY,
            field("files", "Files", FieldKind::Text),
            field("embed", "Embed", FieldKind::Select(&["none", "form", "json"])),
            field("embedTitle", "Embed title", FieldKind::Text),
            field("embedText", "Embed text", FieldKind::Text),
            field("embedUrl", "Embed link", FieldKind::Text),
            field("embedColor", "Embed colour", FieldKind::Color),
            field("embedFields", "Embed fields", FieldKind::Text),
            field("embedInline", "Fields side by side", FieldKind::Checkbox),
            field("embedAuthor", "Embed author", FieldKind::Text),
            field("embedFooter", "Embed footer", FieldKind::Text),
            field("embedImage", "Show the first image in the embed", FieldKind::Checkbox),
            field("embedTime", "Show the time", FieldKind::Checkbox),
            field("embedJson", "Embed JSON", FieldKind::Text),
            field("username", "Name of the sender", FieldKind::Text),
            field("avatarUrl", "Picture of the sender", FieldKind::Text),
            field("mentions", "Notify mentioned people", FieldKind::Checkbox),
            field("threadId", "Thread ID", FieldKind::Text),
            TIMEOUT,
            RETRIES,
            RESULT,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "color.find",
        "Find color",
        &[
            COLOR,
            TOLERANCE,
            SEARCH_IN,
            MONITOR,
            SCREEN_LEFT,
            SCREEN_TOP,
            SCREEN_WIDTH,
            SCREEN_HEIGHT,
            field("pick", "If there are several spots", FieldKind::Select(&["largest", "nearest", "top", "random"])),
            SMALLEST,
            field("found", "Store whether it was found in", FieldKind::Output),
            POINT_X,
            POINT_Y,
            COUNT,
            field("result", "Store all spots in", FieldKind::Output),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "color.wait",
        "Wait for color",
        &[
            COLOR,
            TOLERANCE,
            field("until", "Wait until it", FieldKind::Select(&["appears", "disappears"])),
            SEARCH_IN,
            MONITOR,
            SCREEN_LEFT,
            SCREEN_TOP,
            SCREEN_WIDTH,
            SCREEN_HEIGHT,
            SMALLEST,
            int("everyMs", "Check every", 10.0, 60_000.0),
            PATIENCE,
            POINT_X,
            POINT_Y,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "color.measure",
        "Measure color",
        &[
            COLOR,
            TOLERANCE,
            SEARCH_IN,
            MONITOR,
            SCREEN_LEFT,
            SCREEN_TOP,
            SCREEN_WIDTH,
            SCREEN_HEIGHT,
            field("percent", "Store percentage in", FieldKind::Output),
            field("pixels", "Store number of pixels in", FieldKind::Output),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action(
        "color.get",
        "Get pixel color",
        &[
            field("at", "Position", FieldKind::Select(&["point", "cursor"])),
            int("x", "X position", -100_000.0, 100_000.0),
            int("y", "Y position", -100_000.0, 100_000.0),
            field("result", "Store color in", FieldKind::Output),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("vision.create", "Create recognition model", &[MODEL, field("sizes", "Object size", FieldKind::Select(&["same", "flexible"])), ON_ERROR, ERROR_TO]),
    action(
        "vision.add",
        "Add training image",
        &[
            MODEL,
            IMAGE,
            field("what", "The image shows", FieldKind::Select(&["object", "background"])),
            field("label", "Label", FieldKind::Text),
            field("area", "Object position", FieldKind::Select(PARTS)),
            LEFT,
            TOP,
            WIDTH,
            HEIGHT,
            field("surroundings", "Everything else is background", FieldKind::Checkbox),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("vision.train", "Train recognition model", &[MODEL, RESULT, ON_ERROR, ERROR_TO]),
    action("vision.save", "Save recognition model", &[MODEL, field("path", "Save as", FieldKind::Text), field("withImages", "Include training images", FieldKind::Checkbox), OVERWRITE, ON_ERROR, ERROR_TO]),
    action("vision.load", "Open recognition model", &[MODEL, PATH, ON_ERROR, ERROR_TO]),
    action(
        "vision.detect",
        "Recognize objects",
        &[
            MODEL,
            IMAGE,
            field("area", "Search in", FieldKind::Select(PARTS)),
            LEFT,
            TOP,
            WIDTH,
            HEIGHT,
            field("labels", "Only these labels", FieldKind::Text),
            int("confidence", "Lowest confidence", 0.0, 100.0),
            int("limit", "Most results", 1.0, 1000.0),
            int("offsetX", "Add to X", -100_000.0, 100_000.0),
            int("offsetY", "Add to Y", -100_000.0, 100_000.0),
            RESULT,
            COUNT,
            field("best", "Store best label in", FieldKind::Output),
            field("bestConfidence", "Store its confidence in", FieldKind::Output),
            field("bestX", "Store its center X in", FieldKind::Output),
            field("bestY", "Store its center Y in", FieldKind::Output),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("vision.info", "Get model details", &[MODEL, RESULT, ON_ERROR, ERROR_TO]),
    action("vision.close", "Close recognition model", &[MODEL, ON_ERROR, ERROR_TO]),
];

pub fn is_module(kind: &str) -> bool {
    ["file.", "http.", "ws.", "screen.", "image.", "color.", "discord.", "vision.", "memory."].iter().any(|p| kind.starts_with(p))
}

pub(crate) fn defaults(kind: &str) -> Option<Json> {
    let mut value = match kind {
        "file.read" | "file.info" => json!({ "path": "", "result": "" }),
        "file.write" => json!({ "path": "", "text": "", "mode": "create" }),
        "file.copy" | "file.move" => json!({ "path": "", "to": "", "overwrite": false }),
        "file.delete" => json!({ "path": "", "contents": false, "permanent": false }),
        "file.mkdir" => json!({ "path": "" }),
        "file.exists" => json!({ "path": "", "what": "any", "result": "" }),
        "file.list" => json!({ "path": "", "pattern": "*", "what": "any", "recursive": false, "result": "", "count": "" }),
        "file.watch" => json!({ "path": "", "pattern": "*", "change": "any", "recursive": false, "timeoutMs": 0, "result": "" }),
        "http.request" => json!({
            "method": "GET", "url": "", "query": "", "headers": "", "bodyType": "none", "body": "",
            "timeoutMs": 30_000, "retries": 0, "failOnStatus": true, "result": "", "status": ""
        }),
        "http.download" => json!({
            "url": "", "query": "", "headers": "", "path": "", "overwrite": false, "maxMb": 1000, "timeoutMs": 30_000, "retries": 0
        }),
        "http.upload" => json!({
            "method": "POST", "url": "", "query": "", "headers": "", "path": "", "format": "form", "field": "file",
            "timeoutMs": 30_000, "failOnStatus": true, "result": "", "status": ""
        }),
        "ws.open" => json!({ "url": "", "headers": "", "connection": "main", "timeoutMs": 30_000 }),
        "ws.send" => json!({ "connection": "main", "text": "" }),
        "ws.receive" => json!({ "connection": "main", "timeoutMs": 0, "result": "" }),
        "ws.close" => json!({ "connection": "main" }),
        "screen.capture" => json!({ "area": "full", "monitor": 1, "x": 0, "y": 0, "width": 800, "height": 600, "result": "" }),
        "image.resize" => json!({ "image": [], "mode": "fit", "width": 1280, "height": 720, "percent": 50, "result": "" }),
        "image.save" => json!({ "image": [], "path": "", "format": "auto", "quality": 85, "overwrite": false }),
        "image.load" => json!({ "path": "", "result": "" }),
        "discord.send" => json!({
            "webhook": "", "content": "", "images": [], "imageFormat": "png", "quality": 85, "files": "",
            "embed": "none", "embedTitle": "", "embedText": "", "embedUrl": "", "embedColor": "#5865f2", "embedFields": "",
            "embedInline": false, "embedAuthor": "", "embedFooter": "", "embedImage": true, "embedTime": false, "embedJson": "",
            "username": "", "avatarUrl": "", "mentions": false, "threadId": "", "timeoutMs": 30_000, "retries": 2, "result": ""
        }),
        "color.find" => json!({
            "color": "#00ff00", "tolerance": 10, "area": "full", "monitor": 1, "x": 0, "y": 0, "width": 800, "height": 600,
            "pick": "largest", "smallest": 20, "found": "", "pointX": "", "pointY": "", "count": "", "result": ""
        }),
        "color.wait" => json!({
            "color": "#00ff00", "tolerance": 10, "until": "appears", "area": "full", "monitor": 1, "x": 0, "y": 0, "width": 800, "height": 600,
            "smallest": 20, "everyMs": 200, "timeoutMs": 0, "pointX": "", "pointY": ""
        }),
        "color.measure" => json!({
            "color": "#00ff00", "tolerance": 10, "area": "full", "monitor": 1, "x": 0, "y": 0, "width": 800, "height": 600, "percent": "", "pixels": ""
        }),
        "color.get" => json!({ "at": "point", "x": 0, "y": 0, "result": "" }),
        "vision.create" => json!({ "model": "main", "sizes": "same" }),
        "vision.add" => json!({
            "model": "main", "image": [], "what": "object", "label": "", "area": "full", "x": 0, "y": 0, "width": 32, "height": 32, "surroundings": true
        }),
        "vision.train" | "vision.info" => json!({ "model": "main", "result": "" }),
        "vision.save" => json!({ "model": "main", "path": "", "withImages": true, "overwrite": false }),
        "vision.load" => json!({ "model": "main", "path": "" }),
        "vision.detect" => json!({
            "model": "main", "image": [], "area": "full", "x": 0, "y": 0, "width": 800, "height": 600, "labels": "", "confidence": 80, "limit": 100,
            "offsetX": 0, "offsetY": 0, "result": "", "count": "", "best": "", "bestConfidence": "", "bestX": "", "bestY": ""
        }),
        "vision.close" => json!({ "model": "main" }),
        _ => memory::defaults(kind)?,
    };
    value["onError"] = "stop".into();
    value["errorTo"] = "".into();
    Some(value)
}

/* ---- Executable form ---- */

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Any,
    File,
    Folder,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteMode {
    Create,
    Append,
    Overwrite,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Change {
    Any,
    Created,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Area {
    /// All monitors together.
    Full,
    /// 1 is the main monitor, the others follow from left to right.
    Monitor(u32),
    /// In the coordinates of the mouse steps.
    Region { x: i32, y: i32, width: i32, height: i32 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Size {
    /// Shrinks to these limits and keeps the proportions.
    Fit(u32, u32),
    Exact(u32, u32),
    Percent(u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Png,
    /// With a quality from 1 to 100.
    Jpeg(u8),
    Webp,
    Bmp,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Format::Png => "png",
            Format::Jpeg(_) => "jpg",
            Format::Webp => "webp",
            Format::Bmp => "bmp",
        }
    }
}

/// Attachments of one Discord message.
pub const MAX_ATTACHMENTS: usize = 10;

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    /// Id of the webhook in the settings, never its address.
    pub webhook: String,
    pub thread: Option<String>,
    /// As Discord expects it, without the attachments.
    pub payload: Json,
    /// Adds the time of sending to the first embed.
    pub stamp: bool,
    /// For the image variables of the step.
    pub format: Format,
    pub files: Vec<String>,
    pub timeout: Duration,
    pub retries: u32,
}

/// Part of an image in pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Part {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// A color and how far each of red, green and blue may be off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shade {
    pub rgb: [u8; 3],
    pub limit: u8,
}

/// Which spot of a color is the best.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pick {
    Largest,
    /// To the mouse cursor.
    Nearest,
    Top,
    Random,
}

/// What to do with a color. `smallest` is the number of pixels that a spot needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    Find { pick: Pick, smallest: u32 },
    /// Until there is such a spot, or with `gone` until there is none.
    Wait { gone: bool, smallest: u32, every: Duration, patience: Option<Duration> },
    Measure,
}

/// Steps for a recognition model.
#[derive(Clone, Debug, PartialEq)]
pub enum Vision {
    /// `flexible` also looks for other sizes than in the training images.
    Create { flexible: bool },
    /// Without a label the image is background.
    Add { label: Option<String>, part: Option<Part>, surroundings: bool },
    Train,
    Save { path: String, with_images: bool, overwrite: bool },
    Load { path: String },
    /// `offset` is added to the positions.
    Detect { part: Option<Part>, labels: Vec<String>, confidence: f32, limit: usize, offset: (i32, i32) },
    Info,
    Close,
}

pub type Pairs = Vec<(String, String)>;

/// Where a request goes.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub url: String,
    pub query: Pairs,
    pub headers: Pairs,
    /// Whole request, or for files the time without any progress.
    pub timeout: Duration,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    Read { path: String },
    Write { path: String, text: String, mode: WriteMode },
    Copy { from: String, to: String, overwrite: bool },
    Move { from: String, to: String, overwrite: bool },
    Delete { path: String, contents: bool, permanent: bool },
    CreateFolder { path: String },
    Exists { path: String, what: Kind },
    List { path: String, pattern: String, what: Kind, recursive: bool },
    Info { path: String },
    Watch { path: String, pattern: String, change: Change, recursive: bool, patience: Option<Duration> },
    /// The body comes with its content type.
    Request { method: &'static str, target: Target, body: Option<(&'static str, String)>, retries: u32, fail_on_status: bool },
    Download { target: Target, path: String, overwrite: bool, max_bytes: u64, retries: u32 },
    /// `field` is the name in a form; without it the file is the whole body.
    Upload { method: &'static str, target: Target, path: String, field: Option<String>, fail_on_status: bool },
    Connect { connection: String, target: Target },
    Send { connection: String, text: String },
    Receive { connection: String, patience: Option<Duration> },
    Close { connection: String },
    Capture { area: Area },
    Resize { size: Size },
    SaveImage { path: String, format: Format, overwrite: bool },
    LoadImage { path: String },
    Discord(Box<Message>),
    Vision { model: String, step: Vision },
    Color { shade: Shade, area: Area, look: Look },
    /// Without a position at the mouse cursor.
    PixelColor { at: Option<(i32, i32)> },
    Memory(memory::Memory),
}

/// What a step reports back.
#[derive(Debug, Default)]
pub struct Reply {
    pub message: String,
    /// Values by the key of the parameter that names the variable.
    pub values: Vec<(&'static str, Value)>,
    /// The step failed although there are values, e.g. the status code of an error.
    pub failure: Option<String>,
}

impl Reply {
    pub fn new(message: impl Into<String>) -> Reply {
        Reply { message: message.into(), ..Default::default() }
    }

    pub fn with(mut self, key: &'static str, value: Value) -> Reply {
        self.values.push((key, value));
        self
    }
}

pub type Log<'a> = &'a mut dyn FnMut(LogLevel, String);

/// Reads `name<separator>value` lines.
fn pairs(p: &Params, key: &str, separator: char, label: &str) -> Result<Pairs, String> {
    let mut out = Pairs::new();
    for line in text(p, key, "").lines().map(str::trim).filter(|l| !l.is_empty()) {
        match line.split_once(separator) {
            Some((name, value)) if !name.trim().is_empty() => out.push((name.trim().into(), value.trim().into())),
            // The line itself may be secret.
            _ => return Err(format!("{label}: write one \"name{separator} value\" per line.").replace("= ", "=")),
        }
    }
    Ok(out)
}

fn form(fields: &Pairs) -> String {
    let encode = |s: &str| crate::util::url_encode(s).replace("%20", "+");
    fields.iter().map(|(k, v)| format!("{}={}", encode(k), encode(v))).collect::<Vec<_>>().join("&")
}

/// Builds the call. Everything that can be checked without the outside world is checked here.
pub fn build(kind: &str, p: &Params) -> Result<Call, String> {
    let need = |key: &str, message: &str| match text(p, key, "").trim() {
        "" => Err(message.to_owned()),
        t => Ok(t.to_owned()),
    };
    let path = || need("path", "Enter a path.");
    let millis = |fallback: f64, min: f64| Duration::from_millis(js_round(num(p, "timeoutMs", fallback)).clamp(min, 86_400_000.0) as u64);
    let patience = || Some(millis(0.0, 0.0)).filter(|t| !t.is_zero());
    let retries = || js_round(num(p, "retries", 0.0)).clamp(0.0, 10.0) as u32;
    let connection = || need("connection", "Enter a connection name.");
    let what = || match text(p, "what", "any") {
        "file" => Kind::File,
        "folder" => Kind::Folder,
        _ => Kind::Any,
    };
    let pattern = || match text(p, "pattern", "").trim() {
        "" => "*".to_owned(),
        t => t.to_owned(),
    };
    let target = |schemes: [&str; 2]| -> Result<Target, String> {
        let url = need("url", "Enter an address.")?;
        if !schemes.iter().any(|s| url.get(..s.len()).is_some_and(|start| start.eq_ignore_ascii_case(s))) {
            return Err(format!("The address must start with {} or {}.", schemes[0], schemes[1]));
        }
        Ok(Target { url, query: pairs(p, "query", '=', "Query parameters")?, headers: pairs(p, "headers", ':', "Headers")?, timeout: millis(30_000.0, 100.0) })
    };
    const HTTP: [&str; 2] = ["https://", "http://"];
    let method = |fallback: &'static str| METHODS.iter().copied().find(|m| *m == text(p, "method", "")).unwrap_or(fallback);

    Ok(match kind {
        "file.read" => Call::Read { path: path()? },
        "file.write" => Call::Write {
            path: path()?,
            text: text(p, "text", "").into(),
            mode: match text(p, "mode", "") {
                "append" => WriteMode::Append,
                "overwrite" => WriteMode::Overwrite,
                _ => WriteMode::Create,
            },
        },
        "file.copy" => Call::Copy { from: path()?, to: need("to", "Enter the new path.")?, overwrite: flag(p, "overwrite") },
        "file.move" => Call::Move { from: path()?, to: need("to", "Enter the new path.")?, overwrite: flag(p, "overwrite") },
        "file.delete" => Call::Delete { path: path()?, contents: flag(p, "contents"), permanent: flag(p, "permanent") },
        "file.mkdir" => Call::CreateFolder { path: path()? },
        "file.exists" => Call::Exists { path: path()?, what: what() },
        "file.list" => Call::List { path: path()?, pattern: pattern(), what: what(), recursive: flag(p, "recursive") },
        "file.info" => Call::Info { path: path()? },
        "file.watch" => Call::Watch {
            path: path()?,
            pattern: pattern(),
            change: match text(p, "change", "") {
                "created" => Change::Created,
                "modified" => Change::Modified,
                "deleted" => Change::Deleted,
                "renamed" => Change::Renamed,
                _ => Change::Any,
            },
            recursive: flag(p, "recursive"),
            patience: patience(),
        },
        "http.request" => {
            let target = target(HTTP)?;
            let content = text(p, "body", "");
            let body = match text(p, "bodyType", "none") {
                "json" => {
                    serde_json::from_str::<serde::de::IgnoredAny>(content).map_err(|e| format!("The body is not valid JSON: {e}."))?;
                    Some(("application/json", content.to_owned()))
                }
                "form" => Some(("application/x-www-form-urlencoded", form(&pairs(p, "body", '=', "Body content")?))),
                "text" => Some(("text/plain; charset=utf-8", content.to_owned())),
                _ => None,
            };
            Call::Request { method: method("GET"), target, body, retries: retries(), fail_on_status: flag(p, "failOnStatus") }
        }
        "http.download" => Call::Download {
            target: target(HTTP)?,
            path: path()?,
            overwrite: flag(p, "overwrite"),
            max_bytes: js_round(num(p, "maxMb", 1000.0)).clamp(1.0, 1e6) as u64 * 1024 * 1024,
            retries: retries(),
        },
        "http.upload" => Call::Upload {
            method: if method("POST") == "PUT" { "PUT" } else { "POST" },
            target: target(HTTP)?,
            path: path()?,
            field: if text(p, "format", "form") == "raw" { None } else { Some(need("field", "Enter the name of the form field.")?) },
            fail_on_status: flag(p, "failOnStatus"),
        },
        "ws.open" => {
            let target = target(["wss://", "ws://"])?;
            Call::Connect { connection: connection()?, target }
        },
        "ws.send" => Call::Send { connection: connection()?, text: text(p, "text", "").into() },
        "ws.receive" => Call::Receive { connection: connection()?, patience: patience() },
        "ws.close" => Call::Close { connection: connection()? },
        "screen.capture" => Call::Capture { area: area(p)? },
        "color.get" => Call::PixelColor { at: (text(p, "at", "") != "cursor").then(|| (whole(p, "x", -1e5, 1e5) as i32, whole(p, "y", -1e5, 1e5) as i32)) },
        "color.find" | "color.wait" | "color.measure" => {
            let smallest = js_round(num(p, "smallest", 20.0)).clamp(1.0, 1e6) as u32;
            let limit = crate::condition::channel_limit(js_round(num(p, "tolerance", 10.0)).clamp(0.0, 100.0));
            Call::Color {
                shade: Shade { rgb: crate::condition::parse_hex(text(p, "color", "")).unwrap_or([255; 3]), limit },
                area: area(p)?,
                look: match kind {
                    "color.find" => Look::Find {
                        pick: match text(p, "pick", "") {
                            "nearest" => Pick::Nearest,
                            "top" => Pick::Top,
                            "random" => Pick::Random,
                            _ => Pick::Largest,
                        },
                        smallest,
                    },
                    "color.wait" => Look::Wait {
                        gone: text(p, "until", "") == "disappears",
                        smallest,
                        every: Duration::from_millis(js_round(num(p, "everyMs", 200.0)).clamp(10.0, 60_000.0) as u64),
                        patience: patience(),
                    },
                    _ => Look::Measure,
                },
            }
        }
        "image.resize" => {
            need_image(p)?;
            let (width, height) = (whole(p, "width", 1.0, MAX_SIDE) as u32, whole(p, "height", 1.0, MAX_SIDE) as u32);
            Call::Resize {
                size: match text(p, "mode", "") {
                    "exact" if u64::from(width) * u64::from(height) > MAX_PIXELS => return Err("This size is too large.".into()),
                    "exact" => Size::Exact(width, height),
                    "percent" => Size::Percent(whole(p, "percent", 1.0, 1000.0) as u32),
                    _ => Size::Fit(width, height),
                },
            }
        }
        "image.save" => {
            need_image(p)?;
            let path = path()?;
            let ending = path.rsplit(['\\', '/']).next().and_then(|n| n.rsplit_once('.')).map(|(_, e)| e.to_lowercase()).unwrap_or_default();
            let name = match text(p, "format", "auto") {
                "auto" => if ending == "jpg" { "jpeg" } else { &ending },
                name => name,
            };
            let format = format(name, p).ok_or("Choose a format, or end the name with .png, .jpg, .webp or .bmp.")?;
            Call::SaveImage { path, format, overwrite: flag(p, "overwrite") }
        }
        "image.load" => Call::LoadImage { path: path()? },
        "discord.send" => Call::Discord(Box::new(message(p)?)),
        _ if kind.starts_with("vision.") => {
            let model = need("model", "Enter a model name.")?;
            let part = || {
                let n = |key: &str, min: f64| whole(p, key, min, MAX_SIDE) as u32;
                (text(p, "area", "") == "region").then(|| Part { x: n("x", 0.0), y: n("y", 0.0), width: n("width", 1.0), height: n("height", 1.0) })
            };
            let step = match kind {
                "vision.create" => Vision::Create { flexible: text(p, "sizes", "") == "flexible" },
                "vision.add" => {
                    need_image(p)?;
                    let object = text(p, "what", "") != "background";
                    Vision::Add { label: if object { Some(need("label", "Enter a label.")?) } else { None }, part: part().filter(|_| object), surroundings: flag(p, "surroundings") }
                }
                "vision.train" => Vision::Train,
                "vision.save" => Vision::Save { path: path()?, with_images: flag(p, "withImages"), overwrite: flag(p, "overwrite") },
                "vision.load" => Vision::Load { path: path()? },
                "vision.detect" => {
                    need_image(p)?;
                    Vision::Detect {
                        part: part(),
                        labels: lines(text(p, "labels", "")),
                        // A missing value must not mean "accept everything".
                        confidence: js_round(num(p, "confidence", 80.0)).clamp(0.0, 100.0) as f32 / 100.0,
                        limit: js_round(num(p, "limit", 100.0)).clamp(1.0, 1000.0) as usize,
                        offset: (whole(p, "offsetX", -1e5, 1e5) as i32, whole(p, "offsetY", -1e5, 1e5) as i32),
                    }
                }
                "vision.info" => Vision::Info,
                "vision.close" => Vision::Close,
                _ => return Err(format!("Action type \"{kind}\" is not installed in this version of MonoMacro.")),
            };
            Call::Vision { model, step }
        }
        _ => match memory::build(kind, p) {
            Some(step) => Call::Memory(step?),
            None => return Err(format!("Action type \"{kind}\" is not installed in this version of MonoMacro.")),
        },
    })
}

fn whole(p: &Params, key: &str, min: f64, max: f64) -> f64 {
    js_round(num(p, key, min.max(0.0))).clamp(min, max)
}

fn area(p: &Params) -> Result<Area, String> {
    Ok(match text(p, "area", "") {
        "monitor" => Area::Monitor(whole(p, "monitor", 1.0, 64.0) as u32),
        "region" => {
            let (width, height) = (whole(p, "width", 0.0, MAX_SIDE) as i32, whole(p, "height", 0.0, MAX_SIDE) as i32);
            if width == 0 || height == 0 {
                return Err("The region needs a width and a height.".into());
            }
            Area::Region { x: whole(p, "x", -1e5, 1e5) as i32, y: whole(p, "y", -1e5, 1e5) as i32, width, height }
        }
        _ => Area::Full,
    })
}

fn need_image(p: &Params) -> Result<(), String> {
    if texts(p, "image").iter().all(|n| n.is_empty()) { Err("Choose an image.".into()) } else { Ok(()) }
}

fn format(name: &str, p: &Params) -> Option<Format> {
    FORMATS.contains(&name).then(|| match name {
        "jpeg" => Format::Jpeg(whole(p, "quality", 1.0, 100.0) as u8),
        "webp" => Format::Webp,
        "bmp" => Format::Bmp,
        _ => Format::Png,
    })
}

/* ---- Discord ---- */

/// One entry per line, or a JSON list as "List folder" returns it.
fn lines(source: &str) -> Vec<String> {
    let list: Vec<String> = match serde_json::from_str(source) {
        Ok(list) => list,
        Err(_) => source.lines().map(str::to_owned).collect(),
    };
    list.into_iter().map(|l| l.trim().to_owned()).filter(|l| !l.is_empty()).collect()
}

fn message(p: &Params) -> Result<Message, String> {
    let get = |key: &str| text(p, key, "").trim();
    let limit = |key: &str, label: &str, max: usize| match get(key) {
        t if t.chars().count() > max => Err(format!("{label} can have at most {max} characters.")),
        t => Ok(t.to_owned()),
    };
    let link = |key: &str, label: &str| match get(key) {
        t if t.is_empty() || t.starts_with("https://") || t.starts_with("http://") => Ok(t.to_owned()),
        _ => Err(format!("{label} must start with https://.")),
    };
    if get("webhook").is_empty() {
        return Err("Choose a webhook.".into());
    }
    let mut payload = json!({ "allowed_mentions": { "parse": if flag(p, "mentions") { json!(["users", "roles", "everyone"]) } else { json!([]) } } });
    let content = limit("content", "The message", 2000)?;
    let username = limit("username", "The name of the sender", 80)?;
    let avatar = link("avatarUrl", "The picture of the sender")?;
    for (key, value) in [("content", &content), ("username", &username), ("avatar_url", &avatar)] {
        if !value.is_empty() {
            payload[key] = json!(value);
        }
    }
    let thread = get("threadId");
    if !thread.bytes().all(|b| b.is_ascii_digit()) {
        return Err("The thread ID consists of digits only.".into());
    }
    let format = format(text(p, "imageFormat", "png"), p).unwrap_or(Format::Png);
    let images = texts(p, "images").len();
    let files = lines(get("files"));
    if images + files.len() > MAX_ATTACHMENTS {
        return Err(format!("A message can have at most {MAX_ATTACHMENTS} images and files."));
    }
    let embeds = match get("embed") {
        "form" => vec![embed(p, &limit, &link, (images > 0 && flag(p, "embedImage")).then_some(format))?],
        "json" => match serde_json::from_str(get("embedJson")) {
            Ok(Json::Array(list)) if (1..=10).contains(&list.len()) && list.iter().all(Json::is_object) => list,
            Ok(embed @ Json::Object(_)) => vec![embed],
            _ => return Err("The embed JSON must be an object or a list of up to 10 objects.".into()),
        },
        _ => vec![],
    };
    if content.is_empty() && embeds.is_empty() && images + files.len() == 0 {
        return Err("The message is empty. Add a text, an embed, an image or a file.".into());
    }
    if !embeds.is_empty() {
        payload["embeds"] = json!(embeds);
    }
    Ok(Message {
        webhook: get("webhook").into(),
        thread: (!thread.is_empty()).then(|| thread.into()),
        payload,
        stamp: get("embed") == "form" && flag(p, "embedTime"),
        format,
        files,
        timeout: Duration::from_millis(js_round(num(p, "timeoutMs", 30_000.0)).clamp(100.0, 3_600_000.0) as u64),
        retries: js_round(num(p, "retries", 0.0)).clamp(0.0, 10.0) as u32,
    })
}

fn embed(p: &Params, limit: &dyn Fn(&str, &str, usize) -> Result<String, String>, link: &dyn Fn(&str, &str) -> Result<String, String>, image: Option<Format>) -> Result<Json, String> {
    let mut out = json!({});
    let title = limit("embedTitle", "The embed title", 256)?;
    let description = limit("embedText", "The embed text", 4096)?;
    let url = link("embedUrl", "The embed link")?;
    for (key, value) in [("title", title), ("description", description), ("url", url)] {
        if !value.is_empty() {
            out[key] = json!(value);
        }
    }
    let fields = pairs(p, "embedFields", ':', "Embed fields")?;
    if fields.len() > 25 {
        return Err("An embed can have at most 25 fields.".into());
    }
    if fields.iter().any(|(name, value)| value.is_empty() || name.chars().count() > 256 || value.chars().count() > 1024) {
        return Err("Embed fields need a value. Names can have up to 256 characters and values up to 1024.".into());
    }
    if !fields.is_empty() {
        let inline = flag(p, "embedInline");
        out["fields"] = fields.iter().map(|(name, value)| json!({ "name": name, "value": value, "inline": inline })).collect();
    }
    let author = limit("embedAuthor", "The embed author", 256)?;
    if !author.is_empty() {
        out["author"] = json!({ "name": author });
    }
    let footer = limit("embedFooter", "The embed footer", 2048)?;
    if !footer.is_empty() {
        out["footer"] = json!({ "text": footer });
    }
    if let Some(format) = image {
        out["image"] = json!({ "url": format!("attachment://image1.{}", format.extension()) });
    }
    if out.as_object().is_some_and(|o| o.is_empty()) {
        return Err("The embed is empty.".into());
    }
    if let Some([r, g, b]) = crate::condition::parse_hex(text(p, "embedColor", "")) {
        out["color"] = json!(u32::from_be_bytes([0, r, g, b]));
    }
    Ok(out)
}

/// An address without the parts that may contain secrets.
pub fn public_url(url: &str) -> String {
    let url = url.split(['?', '#']).next().unwrap_or_default();
    match url.split_once("://") {
        Some((scheme, rest)) => {
            let (site, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            mask_webhooks(&format!("{scheme}://{}{path}", site.rsplit('@').next().unwrap_or_default())).into_owned()
        }
        None => url.into(),
    }
}

pub(crate) fn summary(kind: &str, p: &Params) -> Option<String> {
    let show = |key: &str| match text(p, key, "").trim() {
        "" => "(nothing)".to_owned(),
        // The end of a path says more than its beginning.
        t if t.chars().count() > 44 => format!("…{}", t.chars().skip(t.chars().count() - 43).collect::<String>()),
        t => t.to_owned(),
    };
    let url = || match &*public_url(text(p, "url", "").trim()) {
        "" => "(no address)".to_owned(),
        t => truncate(t, 60),
    };
    let name = || text(p, "connection", "").trim().to_owned();
    let model = || text(p, "model", "").trim();
    let image = |key: &str| texts(p, key).first().map_or("(no image)", |n| n).to_owned();
    let n = |key: &str| js_round(num(p, key, 0.0));
    let color = || format!("{} ±{}%", crate::condition::normalize_hex(text(p, "color", "")).unwrap_or("#ffffff".into()).to_uppercase(), n("tolerance"));
    let place = || match text(p, "area", "") {
        "monitor" => format!("on monitor {}", n("monitor")),
        "region" => format!("in {} × {} at ({}, {})", n("width"), n("height"), n("x"), n("y")),
        _ => "on all monitors".into(),
    };
    Some(match kind {
        "color.find" => format!("Find {} {}", color(), place()),
        "color.wait" => format!("Wait until {} {} {}", color(), if text(p, "until", "") == "disappears" { "disappears" } else { "appears" }, place()),
        "color.measure" => format!("Measure {} {}", color(), place()),
        "color.get" if text(p, "at", "") == "cursor" => "Get color at the mouse cursor".into(),
        "color.get" => format!("Get color at ({}, {})", n("x"), n("y")),
        "screen.capture" => match text(p, "area", "") {
            "monitor" => format!("Capture monitor {}", n("monitor")),
            "region" => format!("Capture {} × {} at ({}, {})", n("width"), n("height"), n("x"), n("y")),
            _ => "Capture all monitors".into(),
        },
        "image.resize" => match text(p, "mode", "") {
            "percent" => format!("Resize {} to {}%", image("image"), n("percent")),
            "exact" => format!("Resize {} to {} × {}", image("image"), n("width"), n("height")),
            _ => format!("Fit {} into {} × {}", image("image"), n("width"), n("height")),
        },
        "image.save" => format!("Save {} → {}", image("image"), show("path")),
        "image.load" => format!("Open image {}", show("path")),
        "discord.send" => {
            let attached = texts(p, "images").len() + lines(text(p, "files", "")).len();
            let what = match (text(p, "content", "").trim(), text(p, "embed", "none")) {
                ("", "none") if attached > 0 => "files".to_owned(),
                ("", "none") => "(nothing)".to_owned(),
                ("", _) => "embed".to_owned(),
                (t, _) => format!("\"{}\"", truncate(&t.replace(['\r', '\n'], " "), 40)),
            };
            format!("Send {what} to Discord{}", if attached > 0 { format!(" with {attached} attachment(s)") } else { String::new() })
        }
        "vision.create" => format!("Create model \"{}\"", model()),
        "vision.add" if text(p, "what", "") == "background" => format!("Add {} to \"{}\" as background", image("image"), model()),
        "vision.add" => format!("Add {} to \"{}\" as {}", image("image"), model(), show("label")),
        "vision.train" => format!("Train model \"{}\"", model()),
        "vision.save" => format!("Save model \"{}\" → {}", model(), show("path")),
        "vision.load" => format!("Open model \"{}\" from {}", model(), show("path")),
        "vision.detect" => format!("Find {} in {} with \"{}\"", match lines(text(p, "labels", "")) { l if l.is_empty() => "objects".into(), l => truncate(&l.join(", "), 40) }, image("image"), model()),
        "vision.info" => format!("Details of model \"{}\"", model()),
        "vision.close" => format!("Close model \"{}\"", model()),
        "file.read" => format!("Read {}", show("path")),
        "file.write" => format!("{} {}", if text(p, "mode", "") == "append" { "Append to" } else { "Write" }, show("path")),
        "file.copy" => format!("Copy {} → {}", show("path"), show("to")),
        "file.move" => format!("Move {} → {}", show("path"), show("to")),
        "file.delete" => format!("Delete {}{}", show("path"), if flag(p, "permanent") { " permanently" } else { "" }),
        "file.mkdir" => format!("Create folder {}", show("path")),
        "file.exists" => format!("Check {}", show("path")),
        "file.list" => format!("List {}", show("path")),
        "file.info" => format!("Details of {}", show("path")),
        "file.watch" => format!("Watch {}", show("path")),
        "http.request" => format!("{} {}", text(p, "method", "GET"), url()),
        "http.download" => format!("Download {} → {}", url(), show("path")),
        "http.upload" => format!("Upload {} → {}", show("path"), url()),
        "ws.open" => format!("Connect \"{}\" to {}", name(), url()),
        "ws.send" => format!("Send to \"{}\"", name()),
        "ws.receive" => format!("Wait for message on \"{}\"", name()),
        "ws.close" => format!("Close \"{}\"", name()),
        _ => return memory::summary(kind, p),
    })
}
