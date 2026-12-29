//! The app's own log file, for finding out what happened during unattended runs.

use parking_lot::Mutex;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_SIZE: u64 = 2 * 1024 * 1024;

struct Logger {
    file: PathBuf,
    open: Mutex<Option<File>>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

/// Writes to `monomacro.log` in `dir`; the two previous files are kept.
pub fn init(dir: &Path) {
    let _ = fs::create_dir_all(dir);
    let _ = LOGGER.set(Logger { file: dir.join("monomacro.log"), open: Mutex::new(None) });
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        write(&format!("PANIC in thread {:?}: {info}", std::thread::current().name().unwrap_or("?")));
        default(info);
    }));
}

impl Logger {
    fn write(&self, line: &str) -> std::io::Result<()> {
        let mut open = self.open.lock();
        if fs::metadata(&self.file).is_ok_and(|m| m.len() > MAX_SIZE) {
            *open = None;
            let old = |n: u32| self.file.with_extension(format!("{n}.log"));
            let _ = fs::rename(old(1), old(2));
            let _ = fs::rename(&self.file, old(1));
        }
        if open.is_none() {
            *open = Some(OpenOptions::new().create(true).append(true).open(&self.file)?);
        }
        let result = open.as_mut().map_or(Ok(()), |f| f.write_all(line.as_bytes()));
        if result.is_err() {
            *open = None;
        }
        result
    }
}

/// Problems with the log itself are ignored: they must never affect a run.
pub fn write(message: &str) {
    let line = format!("{}  {message}\r\n", chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f"));
    if cfg!(debug_assertions) {
        eprint!("{line}");
    }
    if let Some(logger) = LOGGER.get() {
        let _ = logger.write(&line);
    }
}

#[macro_export]
macro_rules! note {
    ($($arg:tt)*) => { $crate::logger::write(&format!($($arg)*)) };
}
