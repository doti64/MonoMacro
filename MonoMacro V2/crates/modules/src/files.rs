//! File operations. Paths have already been checked by the guard.
//! Long operations stop when the run is cancelled and clean up after themselves.

use crate::guard::{display, Guard, Leaf};
use crate::Cancel;
use chrono::{DateTime, SecondsFormat, Utc};
use monomacro_core::access::Level;
use monomacro_core::expr::Value;
use monomacro_core::modules::{Call, Kind, Reply, WriteMode, MAX_TEXT};
use monomacro_core::util::thousands;
use serde_json::json;
use std::ffi::c_void;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};
use windows_sys::Win32::Storage::FileSystem::{CopyFileExW, GetDriveTypeW, MoveFileExW, COPY_FILE_FAIL_IF_EXISTS, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::UI::Shell::{
    SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
};

/// Ending of files that are still being written.
pub const TEMPORARY: &str = ".mmtmp";
const MAX_LISTED: usize = 10_000;
/// Virus scanners and indexers can lock files for a moment.
const LOCK_PATIENCE: Duration = Duration::from_secs(1);

pub fn explain(what: &str, path: &Path, e: &io::Error) -> String {
    let path = display(path);
    let why = match e.raw_os_error() {
        Some(2 | 3 | 267) => "it does not exist".into(),
        Some(5) => "Windows denied access, or it is a folder, read-only or in use".into(),
        Some(32 | 33) => "another program is using it".into(),
        Some(80 | 183) => "it already exists".into(),
        Some(39 | 112) => "the disk is full".into(),
        Some(53 | 64 | 67 | 1231) => "the network folder is not available".into(),
        _ => e.to_string(),
    };
    format!("Could not {what} {path}: {why}.")
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

pub fn size_text(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} bytes"),
        1024..1_048_576 => format!("{:.1} KB", bytes as f64 / 1024.0),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

/// A new file next to its destination that disappears unless it is put in place.
pub struct Temporary(PathBuf);

impl Temporary {
    pub fn next_to(target: &Path) -> Temporary {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        Temporary(target.with_file_name(format!("~{}-{n}{TEMPORARY}", std::process::id())))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    pub fn put(self, target: &Path, overwrite: bool, cancel: &Cancel) -> Result<(), String> {
        // Dropping it afterwards finds nothing to remove.
        rename(&self.0, target, overwrite, cancel).map_err(|e| explain("write", target, &e))
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Writes a whole file. It appears only when it is complete.
pub fn store(to: &Path, bytes: &[u8], overwrite: bool, cancel: &Cancel) -> Result<(), String> {
    cancel.check()?;
    let temporary = Temporary::next_to(to);
    let write = || {
        let mut file = File::create_new(temporary.path())?;
        file.write_all(bytes)?;
        file.sync_all()
    };
    write().map_err(|e| explain("write", to, &e))?;
    temporary.put(to, overwrite, cancel)
}

fn rename(from: &Path, to: &Path, overwrite: bool, cancel: &Cancel) -> io::Result<()> {
    let flags = MOVEFILE_WRITE_THROUGH | if overwrite { MOVEFILE_REPLACE_EXISTING } else { 0 };
    let (a, b) = (wide(from), wide(to));
    let start = Instant::now();
    loop {
        if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), flags) } != 0 {
            return Ok(());
        }
        let e = io::Error::last_os_error();
        // Replacing a folder never works, so do not wait for it.
        if !matches!(e.raw_os_error(), Some(5 | 32 | 33)) || start.elapsed() > LOCK_PATIENCE || cancel.stopped() || to.is_dir() {
            return Err(e);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `to` must not exist. Keeps the attributes and dates.
fn copy_file(from: &Path, to: &Path, cancel: &Cancel) -> io::Result<()> {
    let (a, b) = (wide(from), wide(to));
    // Windows removes the incomplete copy when `cancel` becomes true.
    let ok = unsafe { CopyFileExW(a.as_ptr(), b.as_ptr(), None, std::ptr::null::<c_void>(), cancel.flag(), COPY_FILE_FAIL_IF_EXISTS) };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn is_link(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Copies into a new folder. Links are left out, they could lead anywhere.
fn copy_tree(from: &Path, to: &Path, guard: &Guard, cancel: &Cancel) -> Result<(u64, u64), String> {
    fs::create_dir(to).map_err(|e| explain("create", to, &e))?;
    let (mut files, mut skipped) = (0, 0);
    let mut work = || {
        let mut open = vec![(from.to_owned(), to.to_owned())];
        while let Some((from, to)) = open.pop() {
            for entry in fs::read_dir(&from).map_err(|e| explain("read", &from, &e))? {
                cancel.check()?;
                let entry = entry.map_err(|e| explain("read", &from, &e))?;
                let (source, target) = (entry.path(), to.join(entry.file_name()));
                let kind = entry.file_type().map_err(|e| explain("read", &source, &e))?;
                if kind.is_symlink() || guard.check(&source, Level::Read).is_err() {
                    skipped += 1;
                } else if kind.is_dir() {
                    fs::create_dir(&target).map_err(|e| explain("create", &target, &e))?;
                    open.push((source, target));
                } else {
                    copy_file(&source, &target, cancel).map_err(|e| explain("copy", &source, &e))?;
                    files += 1;
                }
            }
        }
        Ok(())
    };
    let result: Result<(), String> = work();
    if let Err(e) = result {
        let _ = fs::remove_dir_all(to);
        return Err(e);
    }
    Ok((files, skipped))
}

fn remove(path: &Path, meta: &fs::Metadata, cancel: &Cancel) -> Result<(), String> {
    let failed = |path: &Path, e: io::Error| explain("delete", path, &e);
    if !meta.is_dir() && !is_link(meta) {
        return fs::remove_file(path).map_err(|e| failed(path, e));
    }
    if is_link(meta) {
        return fs::remove_dir(path).or_else(|_| fs::remove_file(path)).map_err(|e| failed(path, e));
    }
    for entry in fs::read_dir(path).map_err(|e| failed(path, e))? {
        cancel.check()?;
        let entry = entry.map_err(|e| failed(path, e))?;
        let (path, kind) = (entry.path(), entry.file_type());
        // Does not follow links.
        let result = if kind.is_ok_and(|k| k.is_dir()) { fs::remove_dir_all(&path) } else { fs::remove_file(&path).or_else(|_| fs::remove_dir(&path)) };
        result.map_err(|e| failed(&path, e))?;
    }
    fs::remove_dir(path).map_err(|e| failed(path, e))
}

fn recycle(path: &Path) -> Result<(), String> {
    const FIXED: u32 = 3;
    let shown = display(path);
    let hint = "Turn on \"Skip the recycle bin\" to delete it permanently.";
    let root: String = shown.chars().take(3).collect();
    if shown.starts_with("\\\\") || unsafe { GetDriveTypeW(wide(Path::new(&root)).as_ptr()) } != FIXED {
        return Err(format!("Could not delete {shown}: this drive has no recycle bin. {hint}"));
    }
    if shown.encode_utf16().count() >= 260 {
        return Err(format!("Could not delete {shown}: the path is too long for the recycle bin. {hint}"));
    }
    // The list of files ends with a second zero.
    let from: Vec<u16> = shown.encode_utf16().chain([0, 0]).collect();
    let (code, aborted) = unsafe {
        let com = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let mut op: SHFILEOPSTRUCTW = std::mem::zeroed();
        op.wFunc = FO_DELETE;
        op.pFrom = from.as_ptr();
        // Windows asks before it deletes something that does not fit into the bin.
        op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as u16;
        let code = SHFileOperationW(&mut op);
        let aborted = op.fAnyOperationsAborted != 0;
        if com >= 0 {
            CoUninitialize();
        }
        (code, aborted)
    };
    if code != 0 || aborted || fs::symlink_metadata(path).is_ok() {
        return Err(format!("Could not move {shown} to the recycle bin (error {code}). It may be in use."));
    }
    Ok(())
}

/// The text of a file, a response or anything else, and the encoding if it was not UTF-8.
fn decode(bytes: Vec<u8>) -> Result<(String, Option<&'static str>), Vec<u8>> {
    if let Some((encoding, skip)) = encoding_rs::Encoding::for_bom(&bytes) {
        let text = encoding.decode_without_bom_handling(&bytes[skip..]).0.into_owned();
        return Ok((text, (encoding != encoding_rs::UTF_8).then(|| encoding.name())));
    }
    if bytes.contains(&0) {
        return Err(bytes);
    }
    // Files from older Windows programs.
    Ok(String::from_utf8(bytes).map_or_else(|e| (encoding_rs::WINDOWS_1252.decode(e.as_bytes()).0.into_owned(), Some("windows-1252")), |t| (t, None)))
}

/// Wildcards `*` and `?`, several patterns separated by `;`. Upper and lower case are the same.
pub fn matches(patterns: &str, name: &str) -> bool {
    let name: Vec<char> = name.to_lowercase().chars().collect();
    patterns.to_lowercase().split(';').map(str::trim).filter(|p| !p.is_empty()).any(|pattern| {
        let p: Vec<char> = pattern.chars().collect();
        // Goes back to the last star when something does not fit.
        let (mut i, mut j, mut star) = (0, 0, None);
        while j < name.len() {
            if p.get(i) == Some(&'*') {
                star = Some((i, j));
                i += 1;
            } else if p.get(i).is_some_and(|c| *c == '?' || *c == name[j]) {
                i += 1;
                j += 1;
            } else if let Some((s, from)) = star {
                star = Some((s, from + 1));
                (i, j) = (s + 1, from + 1);
            } else {
                return false;
            }
        }
        p[i..].iter().all(|c| *c == '*')
    })
}

fn time_text(time: SystemTime) -> String {
    DateTime::<Utc>::from(time).to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn text_value(text: String) -> Value {
    Value::Text(text.into())
}

/// Runs a file step. Dry runs read, but change nothing.
pub fn run(call: &Call, guard: &Guard, dry: bool, cancel: &Cancel) -> Result<Reply, String> {
    let skipped = |what: String| Ok(Reply::new(format!("Dry run: skipped {what}")));
    match call {
        Call::Read { path } => {
            let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
            let failed = |e| explain("read", &path, &e);
            let mut bytes = Vec::new();
            // One more byte than allowed shows that the file is too large.
            File::open(&path).map_err(failed)?.take(MAX_TEXT as u64 + 1).read_to_end(&mut bytes).map_err(failed)?;
            let size = bytes.len();
            if size > MAX_TEXT {
                return Err(format!("{} is too large to read as text (limit {}).", display(&path), size_text(MAX_TEXT as u64)));
            }
            let (text, encoding) = decode(bytes).map_err(|_| format!("{} is not a text file.", display(&path)))?;
            let note = encoding.map(|e| format!(" ({e})")).unwrap_or_default();
            Ok(Reply::new(format!("Read {} from {}{note}", size_text(size as u64), display(&path))).with("result", text_value(text)))
        }
        Call::Write { path, text, mode } => {
            let need = if *mode == WriteMode::Overwrite { Level::Full } else { Level::Write };
            let path = guard.locate(path, need, Leaf::Follow)?.real;
            if dry {
                return skipped(format!("writing {} to {}", size_text(text.len() as u64), display(&path)));
            }
            let failed = |e| explain("write", &path, &e);
            let fill = |mut file: File| file.write_all(text.as_bytes()).and_then(|()| file.sync_all());
            match mode {
                WriteMode::Append => {
                    // One call, so that lines of several programs do not mix.
                    let mut file = OpenOptions::new().append(true).create(true).open(&path).map_err(failed)?;
                    file.write_all(text.as_bytes()).map_err(failed)?;
                }
                WriteMode::Create | WriteMode::Overwrite => {
                    // The file is either complete or not there at all.
                    let new = *mode == WriteMode::Create;
                    if new && path.exists() {
                        return Err(format!("{} already exists.", display(&path)));
                    }
                    let temporary = Temporary::next_to(&path);
                    fill(File::create_new(temporary.path()).map_err(failed)?).map_err(failed)?;
                    temporary.put(&path, !new, cancel)?;
                }
            }
            let verb = if *mode == WriteMode::Append { "Appended" } else { "Wrote" };
            Ok(Reply::new(format!("{verb} {} to {}", size_text(text.len() as u64), display(&path))))
        }
        Call::Copy { from, to, overwrite } => {
            let from = guard.locate(from, Level::Read, Leaf::Follow)?.real;
            let to = guard.locate(to, if *overwrite { Level::Full } else { Level::Write }, Leaf::Entry)?.named;
            if dry {
                return skipped(format!("copying {} to {}", display(&from), display(&to)));
            }
            let (files, links) = copy(&from, &to, *overwrite, guard, cancel)?;
            let note = if links > 0 { format!(" (left out {links} link(s) or protected folder(s))") } else { String::new() };
            Ok(Reply::new(format!("Copied {} file(s) to {}{note}", thousands(files), display(&to))))
        }
        Call::Move { from, to, overwrite } => {
            let from = guard.locate(from, Level::Full, Leaf::Entry)?.real;
            guard.check_removable(&from)?;
            let to = guard.locate(to, if *overwrite { Level::Full } else { Level::Write }, Leaf::Entry)?.named;
            if dry {
                return skipped(format!("moving {} to {}", display(&from), display(&to)));
            }
            match rename(&from, &to, *overwrite, cancel) {
                Ok(()) => {}
                // Another drive: copy everything first, then remove the original.
                Err(e) if e.raw_os_error() == Some(17) => {
                    let meta = fs::symlink_metadata(&from).map_err(|e| explain("move", &from, &e))?;
                    if is_link(&meta) {
                        return Err(format!("{} is a link and cannot be moved to another drive.", display(&from)));
                    }
                    let (_, left_out) = copy(&from, &to, *overwrite, guard, cancel)?;
                    if left_out > 0 {
                        return Err(format!("Copied to {}, but kept {}: it contains links that cannot be moved to another drive.", display(&to), display(&from)));
                    }
                    remove(&from, &meta, cancel)?;
                }
                Err(e) => {
                    let exists = matches!(e.raw_os_error(), Some(80 | 183)) || (to.is_dir() && from.exists());
                    return Err(if exists { format!("Could not move {}: {} already exists.", display(&from), display(&to)) } else { explain("move", &from, &e) });
                }
            }
            Ok(Reply::new(format!("Moved {} to {}", display(&from), display(&to))))
        }
        Call::Delete { path, contents, permanent } => {
            let path = guard.locate(path, Level::Full, Leaf::Entry)?.real;
            guard.check_removable(&path)?;
            if dry {
                return skipped(format!("deleting {}", display(&path)));
            }
            let failed = |e| explain("delete", &path, &e);
            let meta = fs::symlink_metadata(&path).map_err(failed)?;
            if meta.is_dir() && !is_link(&meta) && !contents && fs::read_dir(&path).map_err(failed)?.next().is_some() {
                return Err(format!("{} is not empty. Turn on \"Delete folders with their contents\" to delete it anyway.", display(&path)));
            }
            if *permanent || is_link(&meta) {
                remove(&path, &meta, cancel)?;
                Ok(Reply::new(format!("Deleted {}", display(&path))))
            } else {
                recycle(&path)?;
                Ok(Reply::new(format!("Moved {} to the recycle bin", display(&path))))
            }
        }
        Call::CreateFolder { path } => {
            let path = guard.locate(path, Level::Write, Leaf::Follow)?.real;
            if path.is_dir() {
                return Ok(Reply::new(format!("{} already exists", display(&path))));
            }
            if dry {
                return skipped(format!("creating the folder {}", display(&path)));
            }
            fs::create_dir_all(&path).map_err(|e| explain("create", &path, &e))?;
            Ok(Reply::new(format!("Created {}", display(&path))))
        }
        Call::Exists { path, what } => {
            let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
            let found = match fs::metadata(&path) {
                Ok(meta) => *what == Kind::Any || (*what == Kind::Folder) == meta.is_dir(),
                Err(e) if matches!(e.raw_os_error(), Some(2 | 3 | 267)) => false,
                Err(e) => return Err(explain("check", &path, &e)),
            };
            let result = if found { "exists" } else { "does not exist" };
            Ok(Reply::new(format!("{} {result}", display(&path))).with("result", Value::Bool(found)))
        }
        Call::List { path, pattern, what, recursive } => {
            let root = guard.locate(path, Level::Read, Leaf::Follow)?.real;
            let mut found = Vec::new();
            let mut open = vec![root.clone()];
            while let Some(folder) = open.pop() {
                let entries = match fs::read_dir(&folder) {
                    Ok(entries) => entries,
                    // Subfolders can be off limits or disappear meanwhile.
                    Err(_) if folder != root => continue,
                    Err(e) => return Err(explain("list", &folder, &e)),
                };
                for entry in entries.flatten() {
                    cancel.check()?;
                    let Ok(kind) = entry.file_type() else { continue };
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let wanted = *what == Kind::Any || (*what == Kind::Folder) == kind.is_dir();
                    if wanted && !name.ends_with(TEMPORARY) && matches(pattern, &name) {
                        found.push(display(&entry.path()));
                        if found.len() > MAX_LISTED {
                            return Err(format!("{} contains more than {} matching entries. Use a narrower name filter.", display(&root), thousands(MAX_LISTED as u64)));
                        }
                    }
                    if *recursive && kind.is_dir() && guard.check(&entry.path(), Level::Read).is_ok() {
                        open.push(entry.path());
                    }
                }
            }
            found.sort_by_cached_key(|p| p.to_lowercase());
            let reply = Reply::new(format!("Found {} in {}", thousands(found.len() as u64), display(&root)));
            Ok(reply.with("count", Value::Num(found.len() as f64)).with("result", text_value(json!(found).to_string())))
        }
        Call::Info { path } => {
            let path = guard.locate(path, Level::Read, Leaf::Follow)?.real;
            let meta = fs::metadata(&path).map_err(|e| explain("check", &path, &e))?;
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let info = json!({
                "path": display(&path),
                "name": path.file_name().unwrap_or_default().to_string_lossy(),
                "type": if meta.is_dir() { "folder" } else { "file" },
                "size": if meta.is_dir() { 0 } else { meta.len() },
                "modified": time_text(modified),
                "created": time_text(meta.created().unwrap_or(modified)),
                "ageSeconds": SystemTime::now().duration_since(modified).unwrap_or_default().as_secs(),
                "readOnly": meta.permissions().readonly(),
            });
            Ok(Reply::new(format!("{}: {}", display(&path), size_text(meta.len()))).with("result", text_value(info.to_string())))
        }
        _ => Err("This is not a file step.".into()),
    }
}

/// Number of files copied and entries left out.
fn copy(from: &Path, to: &Path, overwrite: bool, guard: &Guard, cancel: &Cancel) -> Result<(u64, u64), String> {
    let meta = fs::metadata(from).map_err(|e| explain("copy", from, &e))?;
    if meta.is_dir() {
        if to.starts_with(from) {
            return Err(format!("{} cannot be copied into itself.", display(from)));
        }
        // Merging folders could replace files that nobody thought of.
        if fs::symlink_metadata(to).is_ok() {
            return Err(format!("{} already exists. Folders are only copied to a new place.", display(to)));
        }
        return copy_tree(from, to, guard, cancel);
    }
    if !overwrite && fs::symlink_metadata(to).is_ok() {
        return Err(format!("{} already exists.", display(to)));
    }
    let temporary = Temporary::next_to(to);
    copy_file(from, temporary.path(), cancel).map_err(|e| explain("copy", from, &e))?;
    temporary.put(to, overwrite, cancel)?;
    Ok((1, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_filters() {
        for (p, n) in [("*", "a"), ("*.TXT", "a.txt"), ("*.a;*.b", "x.b"), ("a?c*", "abcd"), ("*a*b", "xaxbab"), ("*.*", "a.b")] {
            assert!(matches(p, n), "{p} {n}");
        }
        for (p, n) in [("*.txt", "a.txt.bak"), ("a?", "a"), ("", "a"), ("*a*b", "xba")] {
            assert!(!matches(p, n), "{p} {n}");
        }
    }

    #[test]
    fn text_encodings() {
        let text = |b: &[u8]| decode(b.to_vec()).map(|r| r.0);
        assert_eq!(text("ä€".as_bytes()), Ok("ä€".into()));
        assert_eq!(text(b"\xef\xbb\xbfa"), Ok("a".into()));
        assert_eq!(text(b"\xff\xfea\0\xe4\0"), Ok("aä".into()));
        assert_eq!(text(b"\xe4"), Ok("ä".into()));
        assert!(text(b"PK\0\x01").is_err());
    }
}
