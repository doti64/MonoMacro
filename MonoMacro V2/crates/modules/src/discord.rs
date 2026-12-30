//! Sends messages through Discord webhooks.

use crate::files::{explain, size_text};
use crate::guard::{display, Guard, Leaf};
use crate::images::encode;
use crate::net::{cause, file_body, while_active, Failure, Net, Progress};
use crate::Cancel;
use bytes::Bytes;
use chrono::{SecondsFormat, Utc};
use monomacro_core::access::Level;
use monomacro_core::actions::LogLevel;
use monomacro_core::engine::Fault;
use monomacro_core::modules::{Format, Log, Message, Reply};
use monomacro_core::picture::Picture;
use monomacro_core::util::{format_ms, truncate};
use parking_lot::Mutex;
use reqwest::header::HeaderMap;
use reqwest::multipart::{Form, Part};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use url::Url;

/// More than any Discord server accepts.
const MAX_TOTAL: u64 = 500 * 1024 * 1024;
const MAX_ANSWER: usize = 256 * 1024;
/// A longer pause than this means that Discord blocks this computer.
const MAX_WAIT: Duration = Duration::from_secs(600);
const MAX_WAITS: u32 = 10;
/// Discord blocks computers that keep using webhooks that do not exist.
const PENALTY: Duration = Duration::from_secs(60);

/// What Discord told this run about its limits. By webhook id, "" is for all.
#[derive(Default)]
pub struct Limits {
    until: HashMap<String, Instant>,
    invalid: HashMap<String, Instant>,
}

pub struct Attachment {
    name: String,
    source: Source,
}

enum Source {
    Memory(Bytes),
    File(PathBuf),
}

/// Encodes the images and checks the files.
pub fn attachments(guard: &Guard, images: &[Arc<Picture>], format: Format, paths: &[String], dry: bool, cancel: &Cancel) -> Result<Vec<Attachment>, String> {
    let mut out = Vec::new();
    let mut total = 0;
    for (i, image) in images.iter().enumerate() {
        cancel.check()?;
        let bytes = if dry { Vec::new() } else { encode(image, format)? };
        total += bytes.len() as u64;
        out.push(Attachment { name: format!("image{}.{}", i + 1, format.extension()), source: Source::Memory(bytes.into()) });
    }
    for path in paths {
        let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
        // An earlier step that creates the file is skipped in dry runs.
        if !dry {
            let meta = std::fs::metadata(&path).map_err(|e| explain("read", &path, &e))?;
            if !meta.is_file() {
                return Err(format!("{} is not a file.", display(&path)));
            }
            total += meta.len();
        }
        out.push(Attachment { name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(), source: Source::File(path) });
    }
    if total > MAX_TOTAL {
        return Err(format!("The attachments are too large for Discord ({}).", size_text(total)));
    }
    Ok(out)
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Json,
}

impl Answer {
    fn seconds(&self, header: &str) -> Option<Duration> {
        self.headers.get(header)?.to_str().ok()?.trim().parse().ok().and_then(seconds)
    }

    fn code(&self) -> u64 {
        self.body["code"].as_u64().unwrap_or(0)
    }

    /// The reason that Discord gives, with the place of the first mistake.
    fn reason(&self) -> String {
        fn first(errors: &Json, path: &str) -> Option<String> {
            if let Some(message) = errors["_errors"][0]["message"].as_str() {
                return Some(format!("{path}: {message}"));
            }
            errors.as_object()?.iter().find_map(|(key, inner)| first(inner, &if path.is_empty() { key.clone() } else { format!("{path}.{key}") }))
        }
        let message = self.body["message"].as_str().unwrap_or_default().trim_end_matches('.').to_owned();
        let text = match first(&self.body["errors"], "") {
            Some(detail) => format!("{message} ({})", detail.trim_end_matches('.')),
            None if message.is_empty() => format!("status {}", self.status.as_u16()),
            None => message,
        };
        truncate(&text, 400)
    }
}

/// Durations from the network can be anything.
fn seconds(n: f64) -> Option<Duration> {
    Duration::try_from_secs_f64(n).ok()
}

async fn post(client: &Client, url: &Url, payload: &Json, attachments: &[Attachment], timeout: Duration) -> Result<Answer, Failure> {
    let progress = Progress::new(Mutex::new(Instant::now()));
    // Without the address, which is secret.
    let failed = |e: reqwest::Error| Failure { harmless: e.is_connect(), temporary: true, after: None, message: format!("Could not reach Discord: {}.", cause(&e.without_url())) };
    let late = || Failure { harmless: false, temporary: true, after: None, message: format!("Discord did not answer within {}.", format_ms(timeout.as_millis() as f64)) };
    let mut request = client.post(url.clone());
    if attachments.is_empty() {
        request = request.header(reqwest::header::CONTENT_TYPE, "application/json").body(payload.to_string());
    } else {
        let mut form = Form::new().part("payload_json", Part::text(payload.to_string()).mime_str("application/json").map_err(|e| cause(&e))?);
        for (i, attachment) in attachments.iter().enumerate() {
            let (body, size) = match &attachment.source {
                Source::Memory(bytes) => (bytes.clone().into(), bytes.len() as u64),
                Source::File(path) => file_body(path, &progress).await?,
            };
            form = form.part(format!("files[{i}]"), Part::stream_with_length(body, size).file_name(attachment.name.clone()));
        }
        request = request.multipart(form);
    }
    let mut response = while_active(&progress, timeout, request.send()).await.ok_or_else(late)?.map_err(failed)?;
    let (status, headers) = (response.status(), response.headers().clone());
    let mut bytes = Vec::new();
    let read = async {
        while let Some(chunk) = response.chunk().await.map_err(failed)? {
            if bytes.len() + chunk.len() > MAX_ANSWER {
                break;
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(())
    };
    let result = tokio::time::timeout(timeout, read).await.unwrap_or_else(|_| Err(late()));
    // Once Discord accepted the message, a lost answer must not send it again.
    if !status.is_success() {
        result?;
    }
    Ok(Answer { status, headers, body: serde_json::from_slice(&bytes).unwrap_or(Json::Null) })
}

impl Net {
    pub(crate) fn discord(&mut self, mut url: Url, message: &Message, attachments: &[Attachment], log: Log) -> Result<Reply, Fault> {
        let id = &message.webhook;
        if self.shared.limits.lock().invalid.get(id).is_some_and(|at| at.elapsed() < PENALTY) {
            return Err("This webhook does not work, so MonoMacro waits a minute before it tries again.".into());
        }
        // Discord then reports whether the message was really created.
        url.query_pairs_mut().append_pair("wait", "true");
        if let Some(thread) = &message.thread {
            url.query_pairs_mut().append_pair("thread_id", thread);
        }
        let mut payload = message.payload.clone();
        if message.stamp {
            payload["embeds"][0]["timestamp"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
        }
        let started = Instant::now();
        let (mut attempt, mut waits) = (0, 0);
        loop {
            self.respect_limits(id, log)?;
            let client = self.client()?;
            let answer = match self.wait(post(&client, &url, &payload, attachments, message.timeout))? {
                Ok(answer) => answer,
                Err(failure) => {
                    self.pause(failure, false, attempt, message.retries, log)?;
                    attempt += 1;
                    continue;
                }
            };
            if answer.headers.get("x-ratelimit-remaining").is_some_and(|v| v == "0") {
                if let Some(time) = answer.seconds("x-ratelimit-reset-after") {
                    self.shared.limits.lock().until.insert(id.clone(), Instant::now() + time.min(MAX_WAIT));
                }
            }
            match answer.status.as_u16() {
                200..=299 => {
                    let took = format_ms(started.elapsed().as_millis() as f64);
                    let with = if attachments.is_empty() { String::new() } else { format!(" with {} attachment(s)", attachments.len()) };
                    return Ok(Reply::new(format!("Sent the message{with} to Discord in {took}")).with("result", answer.body["id"].as_str().unwrap_or_default().into()));
                }
                429 => {
                    let time = answer.body["retry_after"].as_f64().and_then(seconds).or_else(|| answer.seconds("retry-after")).unwrap_or(Duration::from_secs(5));
                    waits += 1;
                    if time > MAX_WAIT || waits > MAX_WAITS {
                        return Err(format!("Discord does not accept more messages for {}.", format_ms(time.as_millis() as f64)).into());
                    }
                    let global = answer.body["global"] == true || answer.headers.contains_key("x-ratelimit-global");
                    // A little longer, because the clocks do not match exactly.
                    let until = Instant::now() + time.max(Duration::from_millis(250)) + Duration::from_millis(50);
                    self.shared.limits.lock().until.insert(if global { String::new() } else { id.clone() }, until);
                }
                code @ (401 | 404) if code == 401 || matches!(answer.code(), 0 | 10015 | 50027) => {
                    self.shared.limits.lock().invalid.insert(id.clone(), Instant::now());
                    return Err("Discord does not know this webhook. It was deleted, or its address is wrong. Enter it again under Settings > Discord webhooks.".into());
                }
                413 => return Err("The attachments are too large for this Discord server. Use JPEG, resize the image or send fewer files.".into()),
                _ if answer.code() == 40005 => return Err("The attachments are too large for this Discord server. Use JPEG, resize the image or send fewer files.".into()),
                code @ 500..=599 => {
                    // Other errors may come after the message was created.
                    let failure = Failure { message: format!("Discord has problems (status {code})."), harmless: code == 503, temporary: true, after: answer.seconds("retry-after") };
                    self.pause(failure, false, attempt, message.retries, log)?;
                    attempt += 1;
                }
                _ => return Err(format!("Discord refused the message: {}.", answer.reason()).into()),
            }
        }
    }

    /// Waits until Discord accepts messages again.
    fn respect_limits(&mut self, id: &str, log: &mut dyn FnMut(LogLevel, String)) -> Result<(), Fault> {
        let now = Instant::now();
        let until = {
            let mut limits = self.shared.limits.lock();
            limits.until.retain(|_, until| *until > now);
            [id, ""].iter().filter_map(|key| limits.until.get(*key)).max().copied()
        };
        let Some(time) = until.map(|u| u - now) else { return Ok(()) };
        if time > Duration::from_millis(500) {
            log(LogLevel::Info, format!("Discord limits how fast messages can be sent. Waiting {}.", format_ms(time.as_millis() as f64)));
        }
        self.wait(async move { tokio::time::sleep(time).await })
    }
}
