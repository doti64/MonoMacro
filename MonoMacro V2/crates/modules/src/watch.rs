//! Waits for changes in folders. A watcher stays active between steps, so a
//! macro that handles files in a loop does not miss what happens meanwhile.

use crate::files::{matches, TEMPORARY};
use crate::guard::display;
use crate::Cancel;
use monomacro_core::expr::Value;
use monomacro_core::modules::{Change, Reply};
use monomacro_core::util::format_ms;
use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Condvar, Mutex};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_WATCHERS: usize = 32;
const MAX_WAITING: usize = 10_000;
/// Programs often save a file in several small writes. They count as one change.
const QUIET: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_millis(50);
const CHECK: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Feed {
    changes: VecDeque<(Change, PathBuf)>,
    lost: bool,
    failed: Option<String>,
}

type Shared = Arc<(Mutex<Feed>, Condvar)>;

struct Watch {
    _watcher: RecommendedWatcher,
    shared: Shared,
    used: Instant,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Request {
    pub folder: PathBuf,
    pub pattern: String,
    pub change: Change,
    pub recursive: bool,
}

#[derive(Default)]
pub struct Watches(HashMap<Request, Watch>);

fn start(request: &Request) -> Result<Watch, String> {
    let shared = Shared::default();
    let (feed, wanted) = (shared.clone(), request.clone());
    let failed = |mut e: notify::Error| {
        e.paths.clear();
        format!("Could not watch {}: {e}.", display(&request.folder))
    };
    let mut watcher = notify::recommended_watcher(move |event| receive(&feed, &wanted, event)).map_err(failed)?;
    let mode = if request.recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
    watcher.watch(&request.folder, mode).map_err(failed)?;
    Ok(Watch { _watcher: watcher, shared, used: Instant::now() })
}

/// Called on the thread of the watcher.
fn receive(shared: &Shared, wanted: &Request, event: notify::Result<notify::Event>) {
    let (feed, changed) = &**shared;
    let event = match event {
        Ok(event) => event,
        Err(e) => {
            feed.lock().failed = Some(e.to_string());
            changed.notify_all();
            return;
        }
    };
    let change = match event.kind {
        _ if event.need_rescan() => {
            feed.lock().lost = true;
            changed.notify_all();
            return;
        }
        EventKind::Create(_) => Change::Created,
        EventKind::Remove(_) => Change::Deleted,
        // The new name follows as an event of its own.
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => return,
        EventKind::Modify(ModifyKind::Name(_)) => Change::Renamed,
        EventKind::Modify(_) => Change::Modified,
        _ => return,
    };
    let Some(path) = event.paths.into_iter().next_back() else { return };
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    // A folder counts as modified whenever something in it changes.
    let noise = name.ends_with(TEMPORARY) || path == wanted.folder || (change == Change::Modified && path.is_dir());
    if noise || (wanted.change != Change::Any && wanted.change != change) || !matches(&wanted.pattern, &name) {
        return;
    }
    let mut feed = feed.lock();
    if feed.changes.len() >= MAX_WAITING {
        feed.changes.pop_front();
        feed.lost = true;
    }
    if feed.changes.back() != Some(&(change, path.clone())) {
        feed.changes.push_back((change, path));
    }
    changed.notify_all();
}

impl Watches {
    /// `None` when the run was stopped.
    pub fn wait(&mut self, request: Request, patience: Option<Duration>, cancel: &Cancel) -> Option<Result<Reply, String>> {
        let started = Instant::now();
        if !self.0.contains_key(&request) {
            if self.0.len() >= MAX_WATCHERS {
                let oldest = self.0.iter().min_by_key(|(_, w)| w.used).map(|(r, _)| r.clone());
                oldest.and_then(|r| self.0.remove(&r));
            }
            match start(&request) {
                Ok(watch) => self.0.insert(request.clone(), watch),
                Err(e) => return Some(Err(e)),
            };
        }
        let watch = self.0.get_mut(&request)?;
        watch.used = started;
        let shared = watch.shared.clone();
        let mut checked = started;
        let mut feed = shared.0.lock();
        loop {
            if cancel.stopped() {
                return None;
            }
            if let Some((change, path)) = feed.changes.pop_front() {
                drop(feed);
                settle(&shared, change, &path, cancel);
                let lost = std::mem::take(&mut shared.0.lock().lost);
                let verb = match change {
                    Change::Created => "created",
                    Change::Deleted => "deleted",
                    Change::Renamed => "renamed",
                    _ => "modified",
                };
                let path = display(&path);
                let note = if lost { " (too many changes at once, some were missed)" } else { "" };
                return Some(Ok(Reply::new(format!("{path} was {verb}{note}")).with("result", Value::Text(path.into()))));
            }
            // Something changed, but Windows could not say what.
            if std::mem::take(&mut feed.lost) {
                let path = display(&request.folder);
                return Some(Ok(Reply::new(format!("Too many changes at once in {path}")).with("result", Value::Text(path.into()))));
            }
            let mut problem = feed.failed.take();
            if checked.elapsed() > CHECK {
                checked = Instant::now();
                let gone = parking_lot::MutexGuard::unlocked(&mut feed, || !request.folder.is_dir());
                problem = problem.or_else(|| gone.then(|| "the folder is not available any more".into()));
            }
            if let Some(problem) = problem {
                drop(feed);
                // The next step starts with a new watcher.
                self.0.remove(&request);
                return Some(Err(format!("Could not watch {}: {problem}.", display(&request.folder))));
            }
            if let Some(patience) = patience.filter(|p| started.elapsed() >= *p) {
                let failure = format!("Nothing changed in {} within {}.", display(&request.folder), format_ms(patience.as_millis() as f64));
                return Some(Ok(Reply { failure: Some(failure), ..Reply::default() }.with("result", Value::Text("".into()))));
            }
            let left = patience.map_or(TICK, |p| p.saturating_sub(started.elapsed()).min(TICK));
            shared.1.wait_for(&mut feed, left);
        }
    }
}

/// Waits until the file stays the same for a moment.
fn settle(shared: &Shared, change: Change, path: &Path, cancel: &Cancel) {
    for _ in 0..20 {
        std::thread::sleep(QUIET);
        let mut feed = shared.0.lock();
        let before = feed.changes.len();
        feed.changes.retain(|(c, p)| p != path || (*c != change && *c != Change::Modified));
        if feed.changes.len() == before || cancel.stopped() {
            return;
        }
    }
}
