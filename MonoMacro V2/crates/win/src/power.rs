//! Keeping Windows from slowing down or suspending long runs.

use windows_sys::Win32::System::Power::*;
use windows_sys::Win32::System::Threading::*;

/// Keeps the computer and display on while it exists. Belongs to the thread that created it.
pub struct KeepAwake(std::marker::PhantomData<*const ()>);

impl KeepAwake {
    pub fn new() -> KeepAwake {
        // SAFETY: no pointers involved.
        unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) };
        KeepAwake(std::marker::PhantomData)
    }
}

impl Default for KeepAwake {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        // SAFETY: no pointers involved.
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}

/// Windows 11 throttles processes whose window is hidden or minimised, which
/// is the normal state of this app while a macro plays.
pub fn disable_throttling() {
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
        StateMask: 0,
    };
    let size = size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32;
    // SAFETY: the pointer and size describe `state`. Failure only means no opt-out.
    unsafe { SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, (&raw const state).cast(), size) };
}

/// Private memory of this process in MiB, and its number of open handles.
pub fn usage() -> (usize, u32) {
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    // SAFETY: the out parameters are valid for writing and have the stated size.
    unsafe {
        let mut memory: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let mut handles = 0;
        K32GetProcessMemoryInfo(GetCurrentProcess(), &mut memory, size_of::<PROCESS_MEMORY_COUNTERS>() as u32);
        GetProcessHandleCount(GetCurrentProcess(), &mut handles);
        (memory.PagefileUsage / (1024 * 1024), handles)
    }
}
