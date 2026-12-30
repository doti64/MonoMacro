//! HTTP requests, downloads and uploads.

use crate::files::{explain, size_text, Temporary};
use crate::guard::{display, Guard};
use crate::socket::Socket;
use crate::discord::Limits;
use crate::Cancel;
use bytes::Bytes;
use futures_util::stream;
use monomacro_core::actions::LogLevel;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::{Log, Reply, Target, MAX_TEXT};
use monomacro_core::util::{format_ms, mask_webhooks};
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE, LOCATION, RETRY_AFTER};
use reqwest::{multipart, Body, Client, Method, Response, StatusCode};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::runtime::Runtime;
use url::Url;

const MAX_REDIRECTS: usize = 10;
const MAX_CONNECTIONS: usize = 32;
const MAX_PAUSE: Duration = Duration::from_secs(60);
const CHUNK: usize = 64 * 1024;

pub struct Net {
    guard: Arc<Guard>,
    cancel: Arc<Cancel>,
    pub(crate) shared: Arc<Shared>,
}

/// What the tasks of a run have in common.
#[derive(Default)]
pub(crate) struct Shared {
    /// Started with the first request, most macros never need it.
    runtime: OnceLock<Runtime>,
    starting: Mutex<()>,
    client: Mutex<Option<Client>>,
    pub(crate) limits: Mutex<Limits>,
    sockets: Mutex<HashMap<String, Arc<Socket>>>,
}

/// An address without the parts that may contain secrets.
pub fn shown(url: &Url) -> String {
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    mask_webhooks(&format!("{}://{}{port}{}", url.scheme(), url.host_str().unwrap_or_default(), url.path())).into_owned()
}

pub(crate) struct Failure {
    pub message: String,
    /// Trying again cannot make the server do something twice.
    pub harmless: bool,
    /// Trying again may help at all.
    pub temporary: bool,
    pub after: Option<Duration>,
}

impl From<String> for Failure {
    fn from(message: String) -> Failure {
        Failure { message, harmless: false, temporary: false, after: None }
    }
}

/// The innermost cause says the most. Never contains the address.
pub fn cause(e: &dyn std::error::Error) -> String {
    let mut e = e;
    while let Some(inner) = e.source() {
        e = inner;
    }
    e.to_string().trim_end_matches('.').to_owned()
}

fn failure(url: &Url, e: reqwest::Error) -> Failure {
    let harmless = e.is_connect();
    let what = if harmless { "Could not connect to" } else { "The connection failed:" };
    Failure { message: format!("{what} {}: {}.", shown(url), cause(&e.without_url())), harmless, temporary: true, after: None }
}

fn timed_out(url: &Url, time: Duration) -> Failure {
    Failure { message: format!("{} did not answer within {}.", shown(url), format_ms(time.as_millis() as f64)), harmless: false, temporary: true, after: None }
}

pub fn headers(target: &Target) -> Result<HeaderMap, String> {
    let mut map = HeaderMap::new();
    for (name, value) in &target.headers {
        // These would contradict the actual request.
        let reserved = ["host", "content-length", "transfer-encoding", "connection", "upgrade"].iter().any(|r| name.eq_ignore_ascii_case(r));
        let key = HeaderName::from_bytes(name.as_bytes()).ok().filter(|_| !reserved).ok_or_else(|| format!("The header \"{name}\" cannot be used."))?;
        // The value may be secret.
        let mut content = HeaderValue::from_str(value).map_err(|_| format!("The value of the header \"{name}\" contains characters that are not allowed."))?;
        content.set_sensitive(true);
        map.append(key, content);
    }
    Ok(map)
}

enum Content<'a> {
    Nothing,
    Text(&'static str, &'a str),
    File { path: &'a Path, field: Option<&'a str> },
}

/// Time of the last progress of an upload.
pub(crate) type Progress = Arc<Mutex<Instant>>;

pub(crate) async fn file_body(path: &Path, progress: &Progress) -> Result<(Body, u64), String> {
    let failed = |e| explain("read", path, &e);
    let file = tokio::fs::File::open(path).await.map_err(failed)?;
    let meta = file.metadata().await.map_err(failed)?;
    if !meta.is_file() {
        return Err(format!("{} is not a file.", display(path)));
    }
    let progress = progress.clone();
    let chunks = stream::try_unfold((file, meta.len()), move |(mut file, left)| {
        let progress = progress.clone();
        async move {
            if left == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            let mut chunk = vec![0; CHUNK.min(left as usize)];
            let n = file.read(&mut chunk).await?;
            if n == 0 {
                return Err(std::io::Error::other("the file became shorter during the upload"));
            }
            chunk.truncate(n);
            *progress.lock() = Instant::now();
            Ok(Some((Bytes::from(chunk), (file, left - n as u64))))
        }
    });
    Ok((Body::wrap_stream(chunks), meta.len()))
}

/// Runs `work` until it is done or makes no progress for `patience`.
pub(crate) async fn while_active<T>(progress: &Progress, patience: Duration, work: impl Future<Output = T>) -> Option<T> {
    tokio::pin!(work);
    loop {
        let deadline = *progress.lock() + patience;
        tokio::select! {
            result = &mut work => return Some(result),
            () = tokio::time::sleep_until(deadline.into()) => {
                if *progress.lock() + patience <= Instant::now() {
                    return None;
                }
            }
        }
    }
}

/// Sends a request and follows redirects, but only to allowed sites.
async fn send(client: &Client, guard: &Guard, method: &str, mut url: Url, target: &Target, content: &Content<'_>, progress: &Progress) -> Result<Response, Failure> {
    let mut method = Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut own_headers = headers(target)?;
    let mut has_body = true;
    for _ in 0..=MAX_REDIRECTS {
        guard.check_site(&url)?;
        let mut request = client.request(method.clone(), url.clone());
        match content {
            Content::Text(kind, text) if has_body => {
                if !own_headers.contains_key(CONTENT_TYPE) {
                    request = request.header(CONTENT_TYPE, *kind);
                }
                request = request.body((*text).to_owned());
            }
            Content::File { path, field } if has_body => {
                let (body, size) = file_body(path, progress).await?;
                request = match field {
                    Some(field) => {
                        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                        request.multipart(multipart::Form::new().part((*field).to_owned(), multipart::Part::stream_with_length(body, size).file_name(name)))
                    }
                    None => {
                        if !own_headers.contains_key(CONTENT_TYPE) {
                            request = request.header(CONTENT_TYPE, "application/octet-stream");
                        }
                        request.header(CONTENT_LENGTH, size).body(body)
                    }
                };
            }
            _ => {}
        }
        let response = request.headers(own_headers.clone()).send().await.map_err(|e| failure(&url, e))?;
        let status = response.status();
        let next = response.headers().get(LOCATION).and_then(|l| l.to_str().ok()).filter(|_| matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308));
        let Some(next) = next else { return Ok(response) };
        let next = url.join(next).ok().filter(|u| matches!(u.scheme(), "http" | "https")).ok_or_else(|| format!("{} redirects to an invalid address.", shown(&url)))?;
        if url.scheme() == "https" && next.scheme() == "http" {
            return Err(format!("{} redirects to an address without encryption.", shown(&url)).into());
        }
        // Headers often contain keys that another server must not get.
        if next.origin() != url.origin() {
            own_headers.clear();
        }
        if status == StatusCode::SEE_OTHER || (method == Method::POST && matches!(status.as_u16(), 301 | 302)) {
            method = Method::GET;
            has_body = false;
        }
        url = next;
    }
    Err(format!("{} redirects too often.", shown(&url)).into())
}

fn status_failure(url: &Url, response: &Response) -> Failure {
    let status = response.status();
    let after = response.headers().get(RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok()).map(Duration::from_secs);
    let code = status.as_u16();
    // 429 and 503 mean that the server did not process the request.
    Failure { message: format!("{} answered {}.", shown(url), status_text(status)), harmless: matches!(code, 429 | 503), temporary: matches!(code, 408 | 429 | 500 | 502..=504), after }
}

pub(crate) fn status_text(status: StatusCode) -> String {
    format!("{} {}", status.as_u16(), status.canonical_reason().unwrap_or_default()).trim_end().to_owned()
}

async fn read_text(url: &Url, mut response: Response) -> Result<String, Failure> {
    let too_large = || Failure::from(format!("The answer of {} is too large (limit {}). Download it to a file instead.", shown(url), size_text(MAX_TEXT as u64)));
    if response.content_length().is_some_and(|n| n > MAX_TEXT as u64) {
        return Err(too_large());
    }
    let kind = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_lowercase();
    let charset = kind.split("charset=").nth(1).and_then(|c| c.split(';').next()).map(|c| c.trim_matches([' ', '"']).to_owned());
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| failure(url, e))? {
        if bytes.len() + chunk.len() > MAX_TEXT {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    let encoding = charset.and_then(|c| encoding_rs::Encoding::for_label(c.as_bytes())).unwrap_or(encoding_rs::UTF_8);
    let text = encoding.decode(&bytes).0.into_owned();
    if text.len() > MAX_TEXT { Err(too_large()) } else { Ok(text) }
}

fn answer(method: &str, url: &Url, status: StatusCode, text: String, started: Instant, fail_on_status: bool) -> Reply {
    let took = format_ms(started.elapsed().as_millis() as f64);
    let message = format!("{method} {} answered {} ({}, {took})", shown(url), status_text(status), size_text(text.len() as u64));
    let failed = fail_on_status && (status.is_client_error() || status.is_server_error());
    Reply { message, failure: failed.then(|| format!("{} answered {}.", shown(url), status_text(status))), ..Reply::default() }
        .with("status", Value::Num(status.as_u16().into()))
        .with("result", Value::Text(text.into()))
}

impl Net {
    pub fn new(guard: Arc<Guard>, cancel: Arc<Cancel>) -> Net {
        Net { guard, cancel, shared: Arc::default() }
    }

    pub fn for_task(&self, cancel: Arc<Cancel>) -> Net {
        Net { guard: self.guard.clone(), cancel, shared: self.shared.clone() }
    }

    /// The complete address of a target, if the macro may use it.
    pub fn address(&self, target: &Target) -> Result<Url, String> {
        let mut url = Url::parse(&target.url).map_err(|e| format!("The address is not valid: {e}."))?;
        if !target.query.is_empty() {
            url.query_pairs_mut().extend_pairs(&target.query);
        }
        self.guard.check_site(&url)?;
        headers(target)?;
        Ok(url)
    }

    fn start(&self) -> Result<(), String> {
        let _one_at_a_time = self.shared.starting.lock();
        if self.shared.runtime.get().is_none() {
            let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).max_blocking_threads(8).thread_name("network").enable_all().build();
            let _ = self.shared.runtime.set(runtime.map_err(|e| format!("Could not start the network: {e}"))?);
        }
        Ok(())
    }

    pub(crate) fn client(&self) -> Result<Client, String> {
        self.start()?;
        let mut current = self.shared.client.lock();
        if current.is_none() {
            let client = Client::builder().redirect(reqwest::redirect::Policy::none()).referer(false).user_agent(concat!("MonoMacro/", env!("CARGO_PKG_VERSION"))).build();
            *current = Some(client.map_err(|e| format!("Could not start the network: {}", cause(&e)))?);
        }
        Ok(current.clone().expect("just created"))
    }

    /// Waits for `work`. Stopping the run drops it, which closes its connection.
    pub(crate) fn wait<T>(&self, work: impl Future<Output = T>) -> Result<T, Fault> {
        let runtime = self.shared.runtime.get().ok_or("The network is not running.".to_owned())?;
        runtime.block_on(async {
            tokio::select! {
                biased;
                () = self.cancel.wait() => Err(Fault::Stopped),
                result = work => Ok(result),
            }
        })
    }

    /// After a failure: pauses if another attempt makes sense, otherwise returns the failure.
    pub(crate) fn pause(&mut self, failure: Failure, repeatable: bool, attempt: u32, retries: u32, log: &mut dyn FnMut(LogLevel, String)) -> Result<(), Fault> {
        if failure.temporary {
            // Proxy settings or network adapters may have changed.
            *self.shared.client.lock() = None;
        }
        if attempt >= retries || !failure.temporary || !(repeatable || failure.harmless) {
            return Err(failure.message.into());
        }
        let time = failure.after.unwrap_or(Duration::from_secs(1 << attempt.min(6))).min(MAX_PAUSE);
        log(LogLevel::Warn, format!("{} Trying again in {} ({} of {retries}).", failure.message, format_ms(time.as_millis() as f64), attempt + 1));
        self.wait(tokio_sleep(time))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn request(&mut self, method: &str, url: Url, target: &Target, body: Option<&(&'static str, String)>, retries: u32, fail_on_status: bool, log: Log) -> Result<Reply, Fault> {
        let content = body.map_or(Content::Nothing, |(kind, text)| Content::Text(kind, text));
        // Repeating these has the same effect as doing them once.
        let repeatable = matches!(method, "GET" | "PUT" | "DELETE");
        let started = Instant::now();
        let mut attempt = 0;
        loop {
            let client = self.client()?;
            let guard = self.guard.clone();
            let last = attempt >= retries;
            let work = async {
                let response = send(&client, &guard, method, url.clone(), target, &content, &Progress::new(Mutex::new(started))).await?;
                let failed = status_failure(&url, &response);
                if !last && failed.temporary && (repeatable || failed.harmless) {
                    return Err(failed);
                }
                let status = response.status();
                Ok((status, read_text(&url, response).await?))
            };
            let limited = async { tokio::time::timeout(target.timeout, work).await };
            match self.wait(limited)?.unwrap_or_else(|_| Err(timed_out(&url, target.timeout))) {
                Ok((status, text)) => return Ok(answer(method, &url, status, text, started, fail_on_status)),
                Err(failure) => self.pause(failure, repeatable, attempt, retries, log)?,
            }
            attempt += 1;
        }
    }

    /// Returns the complete file, which still has to be put in place.
    pub fn download(&mut self, url: Url, target: &Target, to: &Path, max_bytes: u64, retries: u32, log: Log) -> Result<(Temporary, String), Fault> {
        let started = Instant::now();
        let mut attempt = 0;
        loop {
            let client = self.client()?;
            let guard = self.guard.clone();
            let temporary = Temporary::next_to(to);
            match self.wait(save(&client, &guard, &url, target, temporary.path().to_owned(), max_bytes))? {
                Ok(size) => {
                    let took = format_ms(started.elapsed().as_millis() as f64);
                    return Ok((temporary, format!("Downloaded {} from {} to {} in {took}", size_text(size), shown(&url), display(to))));
                }
                Err(failure) => {
                    drop(temporary);
                    self.pause(failure, true, attempt, retries, log)?;
                }
            }
            attempt += 1;
        }
    }

    pub fn upload(&mut self, method: &str, url: Url, target: &Target, path: &Path, field: Option<&str>, fail_on_status: bool) -> Result<Reply, Fault> {
        let client = self.client()?;
        let guard = self.guard.clone();
        let started = Instant::now();
        let content = Content::File { path, field };
        let work = async {
            let progress = Progress::new(Mutex::new(started));
            let sent = while_active(&progress, target.timeout, send(&client, &guard, method, url.clone(), target, &content, &progress)).await;
            let response = sent.ok_or_else(|| timed_out(&url, target.timeout))??;
            let status = response.status();
            let text = tokio::time::timeout(target.timeout, read_text(&url, response)).await.map_err(|_| timed_out(&url, target.timeout))??;
            Ok::<_, Failure>((status, text))
        };
        match self.wait(work)? {
            Ok((status, text)) => Ok(answer(method, &url, status, text, started, fail_on_status)),
            Err(failure) => {
                *self.shared.client.lock() = None;
                Err(failure.message.into())
            }
        }
    }

    /* ---- WebSocket ---- */

    pub fn connect(&mut self, name: &str, url: Url, target: &Target) -> Result<Reply, Fault> {
        self.start()?;
        // Opening it again replaces the old connection.
        self.close(name)?;
        if self.shared.sockets.lock().len() >= MAX_CONNECTIONS {
            return Err(format!("More than {MAX_CONNECTIONS} WebSocket connections are open.").into());
        }
        let socket = self.wait(async { tokio::time::timeout(target.timeout, Socket::open(&url, headers(target)?)).await.unwrap_or_else(|_| Err(timed_out(&url, target.timeout).message)) })??;
        self.shared.sockets.lock().insert(name.to_owned(), Arc::new(socket));
        Ok(Reply::new(format!("Connected \"{name}\" to {}", shown(&url))))
    }

    fn socket(&self, name: &str) -> Result<Arc<Socket>, String> {
        self.shared.sockets.lock().get(name).cloned().ok_or_else(|| format!("There is no open WebSocket \"{name}\"."))
    }

    pub fn send(&mut self, name: &str, text: &str) -> Result<Reply, Fault> {
        let socket = self.socket(name)?;
        self.wait(socket.send(name, text.to_owned()))??;
        Ok(Reply::new(format!("Sent {} to \"{name}\"", size_text(text.len() as u64))))
    }

    pub fn receive(&mut self, name: &str, patience: Option<Duration>) -> Result<Reply, Fault> {
        let socket = self.socket(name)?;
        let nothing = |failure: String| Reply { failure: Some(failure), ..Reply::default() }.with("result", Value::Text("".into()));
        let work = async {
            match patience {
                Some(time) => tokio::time::timeout(time, socket.receive(name)).await.ok(),
                None => Some(socket.receive(name).await),
            }
        };
        match self.wait(work)? {
            Some(Ok((text, missed))) => {
                let note = if missed > 0 { format!(" ({missed} binary or older message(s) were dropped)") } else { String::new() };
                Ok(Reply::new(format!("Received {} on \"{name}\"{note}", size_text(text.len() as u64))).with("result", Value::Text(text.into())))
            }
            Some(Err(closed)) => Ok(nothing(closed)),
            None => Ok(nothing(format!("No message on \"{name}\" within {}.", format_ms(patience.unwrap_or_default().as_millis() as f64)))),
        }
    }

    /// Closing a connection that is not open is fine.
    pub fn close(&mut self, name: &str) -> Result<Reply, Fault> {
        let socket = self.shared.sockets.lock().remove(name);
        let Some(socket) = socket else { return Ok(Reply::new(format!("\"{name}\" was not open"))) };
        self.wait(socket.close())?;
        Ok(Reply::new(format!("Closed \"{name}\"")))
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        let Some(runtime) = self.runtime.take() else { return };
        let sockets = std::mem::take(self.sockets.get_mut());
        if !sockets.is_empty() {
            // Say goodbye, but do not wait long for an answer.
            let _ = runtime.block_on(async { tokio::time::timeout(Duration::from_millis(500), futures_util::future::join_all(sockets.values().map(|s| s.close()))).await });
        }
        runtime.shutdown_background();
    }
}

async fn tokio_sleep(time: Duration) {
    tokio::time::sleep(time).await;
}

async fn save(client: &Client, guard: &Guard, url: &Url, target: &Target, path: PathBuf, max_bytes: u64) -> Result<u64, Failure> {
    let progress = Progress::new(Mutex::new(Instant::now()));
    let request = send(client, guard, "GET", url.clone(), target, &Content::Nothing, &progress);
    let mut response = tokio::time::timeout(target.timeout, request).await.map_err(|_| timed_out(url, target.timeout))??;
    if !response.status().is_success() {
        return Err(status_failure(url, &response));
    }
    let too_large = || Failure::from(format!("{} is larger than the limit of {}.", shown(url), size_text(max_bytes)));
    if response.content_length().is_some_and(|n| n > max_bytes) {
        return Err(too_large());
    }
    let failed = |e| Failure::from(explain("write", &path, &e));
    let mut file = tokio::fs::File::create_new(&path).await.map_err(failed)?;
    let mut size = 0;
    loop {
        // The time limit applies to pauses, large files may take as long as they need.
        let chunk = tokio::time::timeout(target.timeout, response.chunk()).await.map_err(|_| timed_out(url, target.timeout))?;
        let Some(chunk) = chunk.map_err(|e| failure(url, e))? else { break };
        size += chunk.len() as u64;
        if size > max_bytes {
            return Err(too_large());
        }
        file.write_all(&chunk).await.map_err(failed)?;
    }
    file.flush().await.map_err(failed)?;
    file.sync_all().await.map_err(failed)?;
    Ok(size)
}
