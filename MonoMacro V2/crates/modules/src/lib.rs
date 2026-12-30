//! Carries out the steps of the built-in modules except for the screen, see
//! `monomacro_core::modules`. Memory steps are passed on to `monomacro_memory`.
//! Every run has its own [`Modules`]. The tasks of a run share connections, models
//! and opened processes; they close with the last of them.

pub mod color;
mod discord;
mod files;
mod guard;
mod images;
mod net;
mod socket;
mod vision;
mod watch;
mod webhooks;

use guard::{display, Guard, Leaf};
use monomacro_core::access::{Access, Level};
use monomacro_core::control::Control;
use monomacro_core::actions::LogLevel;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::{Call, Log, Reply};
use monomacro_core::modules::memory::Memory as MemoryStep;
use monomacro_core::picture::Picture;
use monomacro_memory::Memory;
use net::Net;
use std::path::Path;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use url::Url;
use watch::Watches;
pub use webhooks::{Webhook, Webhooks};

/// How long a stopped file operation may take to clean up.
const CLEANUP: Duration = Duration::from_secs(3);

/// The stop signal of a run in the forms that Windows and async code need.
pub(crate) struct Cancel {
    flag: AtomicI32,
    signal: tokio::sync::watch::Sender<bool>,
}

impl Cancel {
    fn new(control: &Control) -> Arc<Cancel> {
        let cancel = Arc::new(Cancel { flag: AtomicI32::new(0), signal: tokio::sync::watch::channel(false).0 });
        let stop = cancel.clone();
        control.on_stop(move || {
            stop.flag.store(1, Ordering::Release);
            stop.signal.send_replace(true);
        });
        cancel
    }

    fn stopped(&self) -> bool {
        self.flag.load(Ordering::Acquire) != 0
    }

    fn check(&self) -> Result<(), String> {
        if self.stopped() { Err("Stopped.".into()) } else { Ok(()) }
    }

    /// Valid as long as `self`. Windows only reads it.
    fn flag(&self) -> *mut i32 {
        self.flag.as_ptr()
    }

    async fn wait(&self) {
        // Cannot fail, the sender is `self`.
        let _ = self.signal.subscribe().wait_for(|stopped| *stopped).await;
    }
}

/// Finds the address of a webhook by its id.
pub type FindWebhook = Box<dyn Fn(&str) -> Result<Url, String> + Send + Sync>;

pub struct Modules {
    cancel: Arc<Cancel>,
    guard: Arc<Guard>,
    dry: bool,
    watches: Watches,
    net: Net,
    webhooks: Arc<FindWebhook>,
    models: Arc<vision::Models>,
    memory: Arc<Memory>,
}

enum Message<T> {
    Log(LogLevel, String),
    Done(Result<T, String>),
}

impl Modules {
    /// `private` is a folder that macros can never use.
    pub fn new(control: &Control, access: Access, private: &Path, webhooks: FindWebhook, dry: bool) -> Modules {
        let cancel = Cancel::new(control);
        let memory = Arc::new(Memory::new(access.memory.clone()));
        let guard = Arc::new(Guard::new(access, private));
        Modules { net: Net::new(guard.clone(), cancel.clone()), cancel, guard, dry, watches: Watches::default(), webhooks: Arc::new(webhooks), models: Arc::default(), memory }
    }

    /// For a task of the same run, which `control` stops.
    pub fn for_task(&self, control: &Control) -> Modules {
        let cancel = Cancel::new(control);
        let (guard, webhooks, models, memory) = (self.guard.clone(), self.webhooks.clone(), self.models.clone(), self.memory.clone());
        Modules { net: self.net.for_task(cancel.clone()), cancel, guard, dry: self.dry, watches: Watches::default(), webhooks, models, memory }
    }

    /// Files on a sleeping or unreachable drive can block for minutes. They
    /// must not keep the run from stopping, so they get a thread of their own.
    fn apart<T: Send + 'static>(&self, job: impl FnOnce(&Guard, &Cancel) -> Result<T, String> + Send + 'static) -> Result<T, Fault> {
        self.apart_logged(&mut |_, _| {}, move |guard, cancel, _| job(guard, cancel))
    }

    /// The last argument of `job` writes to the log.
    fn apart_logged<T: Send + 'static>(&self, log: Log, job: impl FnOnce(&Guard, &Cancel, &(dyn Fn(LogLevel, String) + Sync)) -> Result<T, String> + Send + 'static) -> Result<T, Fault> {
        let (done, messages) = mpsc::channel();
        let (guard, cancel) = (self.guard.clone(), self.cancel.clone());
        let worker = std::thread::Builder::new().name("step".into()).spawn(move || {
            let result = job(&guard, &cancel, &|level, line| _ = done.send(Message::Log(level, line)));
            let _ = done.send(Message::Done(result));
        });
        worker.map_err(|e| format!("Could not start the operation: {e}"))?;
        let mut stopped: Option<Instant> = None;
        loop {
            match messages.recv_timeout(Duration::from_millis(50)) {
                Ok(Message::Done(_)) if self.cancel.stopped() => return Err(Fault::Stopped),
                Ok(Message::Log(level, line)) => log(level, line),
                Ok(Message::Done(result)) => return Ok(result?),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err("The operation failed unexpectedly.".into()),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if self.cancel.stopped() && stopped.get_or_insert_with(Instant::now).elapsed() > CLEANUP {
                return Err(Fault::Stopped);
            }
        }
    }

    /// `images` are the images that the step uses, in the order of its fields.
    pub fn run(&mut self, call: &Call, images: &[Arc<Picture>], log: Log) -> Result<Reply, Fault> {
        if self.cancel.stopped() {
            return Err(Fault::Stopped);
        }
        let dry = self.dry;
        match call {
            Call::Watch { path, pattern, change, recursive, patience } => {
                let path = path.clone();
                let folder = self.apart(move |guard, _| {
                    let folder = guard.locate(&path, Level::Read, Leaf::Follow)?.real;
                    if folder.is_dir() || dry { Ok(folder) } else { Err(format!("The folder {} does not exist.", display(&folder))) }
                })?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: did not wait for changes in {}", display(&folder))));
                }
                let request = watch::Request { folder, pattern: pattern.clone(), change: *change, recursive: *recursive };
                self.watches.wait(request, *patience, &self.cancel).ok_or(Fault::Stopped)?.map_err(Fault::from)
            }
            Call::Request { method, target, body, retries, fail_on_status } => {
                let url = self.net.address(target)?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: skipped {method} {}", net::shown(&url))));
                }
                self.net.request(method, url, target, body.as_ref(), *retries, *fail_on_status, log)
            }
            Call::Download { target, path, overwrite, max_bytes, retries } => {
                let url = self.net.address(target)?;
                let (path, overwrite) = (path.clone(), *overwrite);
                let to = self.apart(move |guard, _| {
                    let to = guard.locate(&path, if overwrite { Level::Full } else { Level::Write }, Leaf::Entry)?.named;
                    if !dry && !overwrite && to.exists() {
                        return Err(format!("{} already exists.", display(&to)));
                    }
                    Ok(to)
                })?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: skipped downloading {} to {}", net::shown(&url), display(&to))));
                }
                let (temporary, message) = self.net.download(url, target, &to, *max_bytes, *retries, log)?;
                self.apart(move |_, cancel| temporary.put(&to, overwrite, cancel))?;
                Ok(Reply::new(message))
            }
            Call::Upload { method, target, path, field, fail_on_status } => {
                let url = self.net.address(target)?;
                let path = path.clone();
                let file = self.apart(move |guard, _| Ok(guard.locate(&path, Level::Read, Leaf::Follow)?.real))?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: skipped uploading {} to {}", display(&file), net::shown(&url))));
                }
                self.net.upload(method, url, target, &file, field.as_deref(), *fail_on_status)
            }
            Call::Connect { connection, target } => {
                let url = self.net.address(target)?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: did not connect to {}", net::shown(&url))));
                }
                self.net.connect(connection, url, target)
            }
            Call::Send { connection, text } => {
                if dry {
                    return Ok(Reply::new(format!("Dry run: skipped sending {} to \"{connection}\"", files::size_text(text.len() as u64))));
                }
                self.net.send(connection, text)
            }
            Call::Receive { connection, patience } => {
                if dry {
                    return Ok(Reply::new(format!("Dry run: did not wait for a message on \"{connection}\"")));
                }
                self.net.receive(connection, *patience)
            }
            Call::Close { connection } => {
                if dry {
                    return Ok(Reply::default());
                }
                self.net.close(connection)
            }
            Call::Resize { size } => {
                let (image, size) = (one(images)?, *size);
                let result = self.apart(move |_, _| images::resize(&image, size))?;
                Ok(Reply::new(format!("Resized to {}", result.size())).with("result", Value::Image(Some(result))))
            }
            Call::LoadImage { path } => {
                let path = path.clone();
                let (image, message) = self.apart(move |guard, _| images::load(guard, &path))?;
                Ok(Reply::new(message).with("result", Value::Image(Some(image))))
            }
            Call::SaveImage { path, format, overwrite } => {
                let (image, path, format, overwrite) = (one(images)?, path.clone(), *format, *overwrite);
                self.apart(move |guard, cancel| images::save(&image, guard, &path, format, overwrite, dry, cancel))
            }
            Call::Discord(message) => {
                let url = (self.webhooks)(&message.webhook)?;
                let (paths, format, pictures) = (message.files.clone(), message.format, images.to_vec());
                let attachments = self.apart(move |guard, cancel| discord::attachments(guard, &pictures, format, &paths, dry, cancel))?;
                if dry {
                    return Ok(Reply::new(format!("Dry run: skipped sending a message with {} attachment(s) to Discord", attachments.len())));
                }
                self.net.discord(url, message, &attachments, log)
            }
            Call::Vision { model, step } => self.vision(model, step, images, log),
            // Reading changes nothing, so dry runs do it as well.
            Call::Memory(step @ MemoryStep::Select { .. }) => {
                let (memory, step) = (self.memory.clone(), step.clone());
                // Looks at the files of the approved applications.
                self.apart(move |_, cancel| memory.run(&step, &|| cancel.stopped()).map_err(|fault| match fault {
                    Fault::Failed(message) => message,
                    Fault::Stopped => "Stopped.".into(),
                }))
            }
            Call::Memory(step) => self.memory.run(step, &|| self.cancel.stopped()),
            Call::Capture { .. } | Call::Color { .. } | Call::PixelColor { .. } => Err("The screen is not available here.".into()),
            _ => {
                let call = call.clone();
                self.apart(move |guard, cancel| files::run(&call, guard, dry, cancel))
            }
        }
    }
}

fn one(images: &[Arc<Picture>]) -> Result<Arc<Picture>, String> {
    images.first().cloned().ok_or_else(|| "Choose an image.".into())
}
