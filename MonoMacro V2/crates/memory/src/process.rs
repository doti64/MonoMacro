//! Finds approved processes. A [`Process`] only comes from [`Gate::select`],
//! so every feature that needs one has passed the checks of the user's
//! permissions, and it only offers reading.

use crate::data::{decode, size, Datum};
use crate::error::Error;
use crate::sys::{self, is_denied, is_gone, Handle};
use monomacro_core::access::MemoryAccess;
use monomacro_core::modules::memory::{Address, DataType, Instance, MAX_ADDRESS, MIN_ADDRESS};
use std::path::{Path, PathBuf};

/// The permissions of the user. Fixed for the duration of a run.
pub struct Gate {
    access: MemoryAccess,
}

pub struct Process {
    handle: Handle,
    pub pid: u32,
    /// File name of the program.
    pub name: String,
    pub is_32_bit: bool,
    started: u64,
}

fn file_name(path: &str) -> &str {
    path.rsplit('\\').next().unwrap_or_default()
}

/// Whether both paths lead to the same file, also by way of links and short names.
fn same_file(a: &str, b: &str) -> bool {
    let real = |p: &str| -> Option<PathBuf> { std::fs::canonicalize(Path::new(p)).ok() };
    match (real(a), real(b)) {
        (Some(a), Some(b)) => a == b,
        // The folder of the program may not be accessible.
        _ => a.to_lowercase() == b.to_lowercase(),
    }
}

fn system(e: std::io::Error) -> Error {
    Error::System(e.to_string())
}

impl Gate {
    pub fn new(access: MemoryAccess) -> Gate {
        Gate { access }
    }

    pub fn check_enabled(&self) -> Result<(), Error> {
        if self.access.enabled { Ok(()) } else { Err(Error::Disabled) }
    }

    /// Opens a running process of an approved application.
    pub fn select(&self, app: &str, instance: Instance) -> Result<Process, Error> {
        self.check_enabled()?;
        let same_name = |name: &str| name.to_lowercase() == app.to_lowercase();
        let approved: Vec<&String> = self.access.apps.iter().filter(|path| same_name(file_name(path))).collect();
        let Some(known) = approved.first() else { return Err(Error::NotApproved(app.into())) };
        let name = file_name(known).to_owned();
        let own = std::env::current_exe().map_err(system)?;
        if approved.iter().any(|path| same_file(path, &own.to_string_lossy())) {
            return Err(Error::Own);
        }

        let me = sys::session(std::process::id());
        let (mut found, mut denied, mut elsewhere) = (Vec::new(), false, false);
        for (pid, _) in sys::processes().map_err(system)?.iter().filter(|(_, n)| same_name(n)) {
            // Other users and Windows services are nobody's business here.
            if sys::session(*pid) != me {
                continue;
            }
            // First only a handle that cannot read, to find out which program it is.
            match sys::look(*pid).and_then(|look| Ok((look.path()?, look.started()?, look))) {
                Ok((path, started, look)) if approved.iter().any(|a| same_file(a, &path)) => found.push((started, *pid, look)),
                Ok(_) => elsewhere = true,
                Err(e) => denied |= is_denied(&e),
            }
        }
        found.sort_by_key(|(started, pid, _)| (*started, *pid));
        let count = found.len();
        let chosen = match instance {
            Instance::Only if count > 1 => return Err(Error::Several { app: name, count }),
            Instance::Oldest => found.into_iter().next(),
            _ => found.into_iter().next_back(),
        };
        // `_look` keeps the id from being given to another process until the end.
        let Some((started, pid, _look)) = chosen else {
            return Err(if denied { Error::Denied(name) } else if elsewhere { Error::Elsewhere(name) } else { Error::NotRunning(name) });
        };
        let failed = |e: std::io::Error| if is_denied(&e) { Error::Denied(name.clone()) } else if is_gone(&e) { Error::NotRunning(name.clone()) } else { system(e) };
        let handle = sys::read_only(pid).map_err(failed)?;
        if !handle.is_running() {
            return Err(Error::NotRunning(name));
        }
        let is_32_bit = handle.is_32_bit().map_err(failed)?;
        Ok(Process { handle, pid, is_32_bit, started, name })
    }
}

impl Process {
    pub fn is_running(&self) -> bool {
        self.handle.is_running()
    }

    pub fn is_same(&self, other: &Process) -> bool {
        (self.pid, self.started) == (other.pid, other.started)
    }

    /// The more likely reason if the process is not there any more.
    fn because(&self, reason: Error) -> Error {
        if self.is_running() { reason } else { Error::Ended(self.name.clone()) }
    }

    fn modules(&self) -> Result<Vec<sys::Module>, Error> {
        self.handle.modules(self.is_32_bit).map_err(|e| self.because(system(e)))
    }

    /// Where the program itself is. Not known while it is still starting.
    pub fn base(&self) -> Option<u64> {
        self.modules().ok()?.first().map(|m| m.base)
    }

    pub fn locate(&self, address: &Address) -> Result<u64, Error> {
        let Some(name) = &address.module else { return Ok(address.offset) };
        let modules = self.modules()?;
        let module = modules.iter().find(|m| m.name.to_lowercase() == name.to_lowercase());
        let module = module.ok_or_else(|| Error::NoModule { app: self.name.clone(), module: name.clone() })?;
        if address.offset >= module.size {
            return Err(Error::OutsideModule { module: module.name.clone() });
        }
        Ok(module.base + address.offset)
    }

    pub fn read(&self, address: u64, kind: DataType) -> Result<Datum, Error> {
        if !self.is_running() {
            return Err(Error::Ended(self.name.clone()));
        }
        let mut length = size(kind, self.is_32_bit);
        let last = address.checked_add(length as u64 - 1);
        let limit = if self.is_32_bit { u32::MAX.into() } else { MAX_ADDRESS };
        if address < MIN_ADDRESS || last.is_none_or(|last| last > limit) {
            return Err(Error::OutsideProcess(address));
        }
        let readable = self.handle.readable(address, length);
        // A text may end right before memory that is not in use.
        match kind {
            DataType::Text(_) if readable > 0 => length = readable,
            DataType::Text16(_) if readable > 1 => length = readable & !1,
            _ if readable < length => return Err(self.because(Error::Unreadable(address))),
            _ => {}
        }
        let bytes = self.handle.read(address, length).map_err(|_| self.because(Error::Unreadable(address)))?;
        decode(kind, &bytes).ok_or(Error::NotANumber(address))
    }
}
