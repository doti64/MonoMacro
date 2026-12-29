//! Stop signal of a run. Everything a run waits for wakes up on it.

use parking_lot::{Condvar, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

#[derive(Default)]
pub struct Control {
    stopped: AtomicBool,
    lock: Mutex<()>,
    changed: Condvar,
    on_stop: Mutex<Vec<Box<dyn Fn() + Send + Sync>>>,
}

impl Control {
    pub fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    pub fn stop(&self) {
        let hooks = self.on_stop.lock();
        self.stopped.store(true, Ordering::Release);
        for hook in hooks.iter() {
            hook();
        }
        drop(hooks);
        self.notify();
    }

    /// Runs `hook` when the run is stopped, immediately if it already was.
    pub fn on_stop(&self, hook: impl Fn() + Send + Sync + 'static) {
        let mut hooks = self.on_stop.lock();
        if self.stopped() {
            hook();
        }
        hooks.push(Box::new(hook));
    }

    /// Re-checks the predicates of all waiters.
    pub fn notify(&self) {
        drop(self.lock.lock());
        self.changed.notify_all();
    }

    /// Blocks until `ready` returns true. False when the run was stopped.
    pub fn wait_until(&self, ready: impl Fn() -> bool) -> bool {
        let mut guard = self.lock.lock();
        loop {
            if self.stopped() {
                return false;
            }
            if ready() {
                return true;
            }
            self.changed.wait(&mut guard);
        }
    }

    /// Blocks for `time`. False when the run was stopped.
    pub fn wait_for(&self, time: Duration) -> bool {
        let deadline = std::time::Instant::now() + time;
        let mut guard = self.lock.lock();
        while !self.stopped() {
            if self.changed.wait_until(&mut guard, deadline).timed_out() {
                return !self.stopped();
            }
        }
        false
    }
}
