//! Looks at a value again and again on a thread of its own and collects the
//! changes, so that a macro does not miss any while it does something else.

use crate::data::Datum;
use crate::error::Error;
use crate::process::Process;
use crate::Reading;
use monomacro_core::modules::memory::{DataType, When};
use parking_lot::{Condvar, Mutex};
use std::collections::VecDeque;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Changes that wait to be collected. The oldest are dropped.
pub const MAX_WAITING: usize = 1000;
const TICK: Duration = Duration::from_millis(50);

struct Feed {
    /// Value and the one before it.
    changes: VecDeque<(Datum, Datum)>,
    last: Datum,
    missed: u64,
    failed: Option<Error>,
    stopped: bool,
}

/// What a macro waits for. Outlives the monitor.
pub struct Shared {
    feed: Mutex<Feed>,
    changed: Condvar,
    process: Arc<Process>,
    address: u64,
    kind: DataType,
}

/// Ends its thread when it is dropped.
pub struct Monitor {
    pub shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
}

pub enum Waited {
    Change(Reading),
    /// The time is over. Holds the present value.
    Nothing(Reading),
    /// The run was stopped.
    Stopped,
}

impl Monitor {
    /// Also gives the present value.
    pub fn start(process: Arc<Process>, address: u64, kind: DataType, when: When, every: Duration) -> Result<(Monitor, Datum), Error> {
        let first = process.read(address, kind)?;
        let feed = Feed { changes: VecDeque::new(), last: first.clone(), missed: 0, failed: None, stopped: false };
        let shared = Arc::new(Shared { feed: Mutex::new(feed), changed: Condvar::new(), process, address, kind });
        let own = shared.clone();
        let worker = std::thread::Builder::new().name("memory monitor".into()).spawn(move || own.watch(when, every));
        let worker = worker.map_err(|e| Error::System(e.to_string()))?;
        Ok((Monitor { shared, worker: Some(worker) }, first))
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        self.shared.feed.lock().stopped = true;
        self.shared.changed.notify_all();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Shared {
    fn watch(&self, when: When, every: Duration) {
        loop {
            let next = Instant::now() + every;
            let mut feed = self.feed.lock();
            while !feed.stopped && !self.changed.wait_until(&mut feed, next).timed_out() {}
            if feed.stopped {
                return;
            }
            drop(feed);
            let result = self.process.read(self.address, self.kind);
            let mut feed = self.feed.lock();
            let value = match result {
                Ok(value) => value,
                Err(e) => {
                    feed.failed = Some(e);
                    self.changed.notify_all();
                    return;
                }
            };
            if value == feed.last {
                continue;
            }
            let previous = std::mem::replace(&mut feed.last, value.clone());
            let wanted = match when {
                When::Changes => true,
                When::Increases => previous.is_below(&value) == Some(true),
                When::Decreases => value.is_below(&previous) == Some(true),
            };
            if wanted {
                if feed.changes.len() >= MAX_WAITING {
                    feed.changes.pop_front();
                    feed.missed += 1;
                }
                feed.changes.push_back((value, previous));
                self.changed.notify_all();
            }
        }
    }

    fn reading(&self, value: Datum, previous: Datum) -> Reading {
        Reading { process: self.process.name.clone(), address: self.address, kind: self.kind, value, previous }
    }

    /// The oldest change that was not collected yet, with the number of missed ones before it.
    /// Changes from before the process ended still count.
    pub fn wait(&self, name: &str, patience: Option<Duration>, stopped: &dyn Fn() -> bool) -> Result<(Waited, u64), Error> {
        let started = Instant::now();
        let mut feed = self.feed.lock();
        loop {
            if stopped() {
                return Ok((Waited::Stopped, 0));
            }
            if let Some((value, previous)) = feed.changes.pop_front() {
                return Ok((Waited::Change(self.reading(value, previous)), std::mem::take(&mut feed.missed)));
            }
            if let Some(e) = &feed.failed {
                return Err(e.clone());
            }
            if feed.stopped {
                return Err(Error::MonitorStopped(name.into()));
            }
            let left = patience.map_or(TICK, |p| p.saturating_sub(started.elapsed()).min(TICK));
            if left.is_zero() {
                return Ok((Waited::Nothing(self.reading(feed.last.clone(), feed.last.clone())), 0));
            }
            self.changed.wait_for(&mut feed, left);
        }
    }
}
