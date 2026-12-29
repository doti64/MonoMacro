//! Precise waiting.

use monomacro_core::control::Control;
use std::ptr::{null, null_mut};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_FAILED};
use windows_sys::Win32::System::Threading::*;

struct Handle(HANDLE);

// SAFETY: event and timer handles may be used from any thread.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and closed once.
        unsafe { CloseHandle(self.0) };
    }
}

/// Waits with sub-millisecond precision and without busy waiting.
pub struct Sleeper {
    control: Arc<Control>,
    /// `None` when Windows has no handles left; waits are less precise then.
    handles: Option<(Handle, Arc<Handle>)>,
}

impl Sleeper {
    pub fn new(control: Arc<Control>) -> Sleeper {
        // SAFETY: plain creation calls; results are checked before use.
        let (timer, stop) = unsafe {
            let access = TIMER_ALL_ACCESS;
            let mut timer = CreateWaitableTimerExW(null(), null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, access);
            if timer.is_null() {
                // Before Windows 10 1803.
                timer = CreateWaitableTimerExW(null(), null(), 0, access);
            }
            (Handle(timer), Handle(CreateEventW(null(), 1, 0, null())))
        };
        let handles = (!timer.0.is_null() && !stop.0.is_null()).then(|| (timer, Arc::new(stop)));
        if let Some((_, stop)) = &handles {
            let stop = stop.clone();
            control.on_stop(move || {
                // SAFETY: the closure keeps the event alive.
                unsafe { SetEvent(stop.0) };
            });
        }
        Sleeper { control, handles }
    }

    /// False when the run was stopped.
    pub fn sleep(&self, time: Duration) -> bool {
        let Some((timer, stop)) = &self.handles else { return self.control.wait_for(time) };
        let deadline = Instant::now() + time;
        loop {
            if self.control.stopped() {
                return false;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return true;
            }
            // Negative = relative, in units of 100 ns.
            let due = -((left.as_nanos() / 100).clamp(1, i64::MAX as u128) as i64);
            let handles = [stop.0, timer.0];
            // SAFETY: both handles are owned by `self`; `due` and `handles` outlive the calls.
            let failed = unsafe {
                SetWaitableTimer(timer.0, &due, 0, None, null_mut(), 0) == 0
                    || WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) == WAIT_FAILED
            };
            if failed {
                return self.control.wait_for(left);
            }
        }
    }
}
