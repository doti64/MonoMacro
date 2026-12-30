//! Optional module that reads the memory of applications which the user
//! approved. The engine knows nothing about it: like the other modules it
//! receives a step and gives back a [`Reply`] with values for variables.
//!
//! * `sys`: the few functions of Windows that are needed, all of them read-only
//! * `process`: permissions, finding processes, reading
//! * `data`: turning bytes into values
//! * `monitor`: noticing changes
//!
//! New features build on `Process`, which only exists for approved
//! applications and cannot write. See docs/MEMORY.md.

#![cfg(windows)]

mod data;
mod error;
mod monitor;
mod process;
mod sys;

pub use error::Error;

use data::{hex, Datum};
use monitor::{Monitor, Waited};
use monomacro_core::access::MemoryAccess;
use monomacro_core::engine::Fault;
use monomacro_core::expr::Value;
use monomacro_core::modules::memory::{DataType, Memory as Step};
use monomacro_core::modules::Reply;
use monomacro_core::util::format_ms;
use parking_lot::Mutex;
use process::{Gate, Process};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;

const MAX_PROCESSES: usize = 32;
const MAX_MONITORS: usize = 32;
/// Values to compare with, per process. A macro that reads more places starts anew.
const MAX_SEEN: usize = 4096;

/// Everything that a run has open. Its tasks share it, and dropping it ends
/// all monitors and closes all processes.
pub struct Memory {
    gate: Gate,
    processes: Mutex<HashMap<String, Arc<Selected>>>,
    monitors: Mutex<HashMap<String, Monitor>>,
}

struct Selected {
    process: Arc<Process>,
    /// What the last read of a place gave.
    seen: Mutex<HashMap<(u64, DataType), Datum>>,
}

/// A value and what it was before.
pub(crate) struct Reading {
    process: String,
    address: u64,
    kind: DataType,
    value: Datum,
    previous: Datum,
}

impl Reading {
    fn changed(&self) -> bool {
        self.value != self.previous
    }

    /// The results that "Read memory value" and "Wait for memory change" have in common.
    fn put_into(&self, reply: Reply, missed: Option<u64>) -> Reply {
        let difference = self.value.minus(&self.previous);
        let mut result = json!({
            "value": self.value.json(),
            "previous": self.previous.json(),
            "changed": self.changed(),
            "difference": difference.as_ref().map(Datum::json),
            "type": self.kind.name(),
            "address": hex(self.address),
            "process": self.process,
        });
        if let Some(missed) = missed {
            result["missed"] = json!(missed);
        }
        let reply = reply
            .with("changed", Value::Bool(self.changed()))
            .with("value", self.value.value())
            .with("previous", self.previous.value())
            .with("result", result.to_string().as_str().into());
        match difference {
            Some(d) => reply.with("difference", d.value()),
            None => reply,
        }
    }
}

impl Memory {
    pub fn new(access: MemoryAccess) -> Memory {
        Memory { gate: Gate::new(access), processes: Mutex::default(), monitors: Mutex::default() }
    }

    fn selected(&self, name: &str) -> Result<Arc<Selected>, Error> {
        self.gate.check_enabled()?;
        self.processes.lock().get(name).cloned().ok_or_else(|| Error::NoProcess(name.into()))
    }

    /// Carries out a step. `stopped` tells whether the run was stopped.
    pub fn run(&self, step: &Step, stopped: &dyn Fn() -> bool) -> Result<Reply, Fault> {
        match step {
            Step::Select { process: name, app, instance } => {
                let process = self.gate.select(app, *instance)?;
                let bits = if process.is_32_bit { 32 } else { 64 };
                let message = format!("Selected {} (process {}, {bits}-bit) as \"{name}\"", process.name, process.pid);
                let result = json!({ "name": process.name, "pid": process.pid, "bits": bits, "base": process.base().map(hex) });
                let reply = Reply::new(message).with("pid", Value::Num(process.pid.into())).with("result", result.to_string().as_str().into());
                let mut all = self.processes.lock();
                match all.get(name) {
                    // A macro may select it again in a loop. Its values can still be compared.
                    Some(old) if old.process.is_same(&process) => {}
                    None if all.len() >= MAX_PROCESSES => return Err(Error::TooMany { what: "selected processes", limit: MAX_PROCESSES }.into()),
                    _ => _ = all.insert(name.clone(), Arc::new(Selected { process: Arc::new(process), seen: Mutex::default() })),
                }
                Ok(reply)
            }
            Step::Read { process, address, kind } => {
                let selected = self.selected(process)?;
                let address = selected.process.locate(address)?;
                let value = selected.process.read(address, *kind)?;
                let mut seen = selected.seen.lock();
                if seen.len() >= MAX_SEEN && !seen.contains_key(&(address, *kind)) {
                    seen.clear();
                }
                // The first time there is nothing to compare with, so nothing has changed.
                let previous = seen.insert((address, *kind), value.clone()).unwrap_or_else(|| value.clone());
                drop(seen);
                let reading = Reading { process: selected.process.name.clone(), address, kind: *kind, value, previous };
                let before = if reading.changed() { format!(", before {}", reading.previous.shown()) } else { String::new() };
                Ok(reading.put_into(Reply::new(format!("{} contains {}{before}", hex(address), reading.value.shown())), None))
            }
            Step::Monitor { monitor: name, process, address, kind, when, every } => {
                let selected = self.selected(process)?;
                let address = selected.process.locate(address)?;
                // Dropped after the lock is released, because that waits for its thread.
                let old;
                let mut monitors = self.monitors.lock();
                if monitors.len() >= MAX_MONITORS && !monitors.contains_key(name) {
                    return Err(Error::TooMany { what: "memory monitors", limit: MAX_MONITORS }.into());
                }
                let (monitor, now) = Monitor::start(selected.process.clone(), address, *kind, *when, *every)?;
                old = monitors.insert(name.clone(), monitor);
                drop(monitors);
                let again = if old.is_some() { " again" } else { "" };
                Ok(Reply::new(format!("Monitoring {}{again}, which now contains {}", hex(address), now.shown())))
            }
            Step::Wait { monitor: name, patience } => {
                self.gate.check_enabled()?;
                // Without the lock, so that other tasks can go on and stop the monitor.
                let shared = self.monitors.lock().get(name).map(|m| m.shared.clone()).ok_or_else(|| Error::NoMonitor(name.clone()))?;
                match shared.wait(name, *patience, stopped)? {
                    (Waited::Stopped, _) => Err(Fault::Stopped),
                    (Waited::Change(reading), missed) => {
                        let note = if missed > 0 { format!(" ({missed} earlier change(s) were missed)") } else { String::new() };
                        let message = format!("{} changed from {} to {}{note}", hex(reading.address), reading.previous.shown(), reading.value.shown());
                        Ok(reading.put_into(Reply::new(message), Some(missed)))
                    }
                    (Waited::Nothing(reading), _) => {
                        let time = format_ms(patience.unwrap_or_default().as_millis() as f64);
                        let mut reply = reading.put_into(Reply::default(), Some(0));
                        reply.failure = Some(format!("Nothing changed at {} within {time}.", hex(reading.address)));
                        Ok(reply)
                    }
                }
            }
            Step::Stop { monitor } => {
                let stopped: Vec<Monitor> = {
                    let mut monitors = self.monitors.lock();
                    match monitor {
                        Some(name) => monitors.remove(name).into_iter().collect(),
                        None => monitors.drain().map(|(_, m)| m).collect(),
                    }
                };
                Ok(Reply::new(match (stopped.len(), monitor) {
                    (0, Some(name)) => format!("The memory monitor \"{name}\" is not running"),
                    (0, None) => "No memory monitor is running".into(),
                    (n, None) => format!("Stopped {n} memory monitor(s)"),
                    (_, Some(name)) => format!("Stopped the memory monitor \"{name}\""),
                }))
            }
        }
    }
}
