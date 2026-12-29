//! Decides which files, folders and sites a macro may use.
//!
//! Paths are compared after following links and short names, so a link inside
//! an allowed folder does not lead out of it.

use crate::files::explain;
use monomacro_core::access::{Access, Level};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use url::Url;

pub struct Guard {
    access: Access,
    /// MonoMacro's own data, which macros never touch.
    protected: PathBuf,
    /// Real locations of the allowed folders, once they were reachable.
    known: Mutex<HashMap<usize, PathBuf>>,
}

pub struct Place {
    /// Where the path really leads.
    pub real: PathBuf,
    /// The same with the last name as it was written, for new names.
    pub named: PathBuf,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Leaf {
    /// If the path is a link, its target counts.
    Follow,
    /// The entry itself, e.g. to delete a link instead of its target.
    Entry,
}

impl Guard {
    pub fn new(access: Access, protected: &Path) -> Guard {
        let protected = fs::canonicalize(protected).unwrap_or_else(|_| protected.to_owned());
        Guard { access, protected, known: Mutex::default() }
    }

    fn folder(&self, index: usize) -> Option<PathBuf> {
        if let Some(path) = self.known.lock().get(&index) {
            return Some(path.clone());
        }
        // Not under the lock, because an unreachable network drive takes long.
        let real = fs::canonicalize(parse(&self.access.folders[index].path).ok()?).ok()?;
        self.known.lock().insert(index, real.clone());
        Some(real)
    }

    /// Finds the real location of a path and checks that the macro may use it like this.
    pub fn locate(&self, path: &str, need: Level, leaf: Leaf) -> Result<Place, String> {
        let written = parse(path)?;
        let is_link = || fs::symlink_metadata(&written).is_ok_and(|m| m.file_type().is_symlink());
        let place = if leaf == Leaf::Entry {
            let (Some(parent), Some(name)) = (written.parent(), written.file_name()) else {
                return Err(format!("{path} is a drive, not a file or folder."));
            };
            let named = resolve(parent)?.join(name);
            Place { real: if is_link() { named.clone() } else { resolve(&written)? }, named }
        } else {
            let real = resolve(&written)?;
            Place { named: real.clone(), real }
        };
        self.check(&place.real, need)?;
        self.check(&place.named, need)?;
        Ok(place)
    }

    /// `real` has to be a resolved path.
    pub fn check(&self, real: &Path, need: Level) -> Result<(), String> {
        let shown = display(real);
        if within(real, &self.protected) {
            return Err(format!("{shown} belongs to MonoMacro itself. Macros cannot use it."));
        }
        if self.access.all_files {
            return Ok(());
        }
        // The innermost folder decides, so a folder inside another one can be more restricted.
        let folders = (0..self.access.folders.len()).filter_map(|i| Some((self.folder(i)?, self.access.folders[i].access)));
        let best = folders.filter(|(folder, _)| within(real, folder)).max_by_key(|(folder, _)| folder.components().count());
        let missing = match (best, need) {
            (None, _) => return Err(format!("Macros may not use {shown}. Allow its folder under Settings > File access.")),
            (Some((_, level)), need) if level >= need => return Ok(()),
            (_, Level::Full) => "replace, move or delete files",
            _ => "write files",
        };
        Err(format!("Macros may not {missing} in the folder of {shown}. Change its access under Settings > File access."))
    }

    /// Refuses to remove allowed folders themselves and anything that contains one.
    pub fn check_removable(&self, real: &Path) -> Result<(), String> {
        let mut folders = (0..self.access.folders.len()).filter_map(|i| self.folder(i));
        if within(&self.protected, real) || folders.any(|folder| within(&folder, real)) {
            return Err(format!("{} is or contains a folder from the settings, so macros cannot move or delete it.", display(real)));
        }
        Ok(())
    }

    pub fn check_site(&self, url: &Url) -> Result<(), String> {
        let host = url.host_str().unwrap_or_default().to_lowercase();
        let port = url.port_or_known_default().unwrap_or(0);
        if !host.is_empty() && self.access.sites.iter().any(|site| site_matches(site, &host, port)) {
            return Ok(());
        }
        let site = if matches!(port, 80 | 443) { host } else { format!("{host}:{port}") };
        Err(format!("Macros may not connect to {site}. Allow it under Settings > Network access."))
    }
}

/// `example.com` covers the usual ports, `example.com:*` all of them.
fn site_matches(site: &str, host: &str, port: u16) -> bool {
    if site == "*" {
        return true;
    }
    let site = site.split_once("://").map_or(site, |(_, rest)| rest);
    let site = site.split('/').next().unwrap_or_default();
    let (site, any_port) = site.strip_suffix(":*").map_or((site, false), |s| (s, true));
    let (site, subdomains) = site.strip_prefix("*.").map_or((site, false), |s| (s, true));
    // Brings international names and addresses into the form that requests use.
    let Ok(allowed) = Url::parse(&format!("http://{site}")) else { return false };
    let Some(name) = allowed.host_str().filter(|h| !h.contains('*')) else { return false };
    let same_port = any_port || allowed.port().map_or(matches!(port, 80 | 443), |p| p == port);
    let same_host = if subdomains { host.strip_suffix(name).is_some_and(|sub| sub.len() > 1 && sub.ends_with('.')) } else { host == name };
    same_port && same_host
}

/// Checks the form of a path. The result is absolute and has no `.` or `..`.
fn parse(path: &str) -> Result<PathBuf, String> {
    let text = path.trim().replace('/', "\\");
    let bad = |why: &str| Err(format!("\"{}\" is not a usable path: {why}.", monomacro_core::util::truncate(path.trim(), 200)));
    let (root, rest) = if let Some(share) = text.strip_prefix("\\\\") {
        let mut parts = share.splitn(3, '\\');
        match (parts.next(), parts.next(), parts.next()) {
            // Also keeps out device paths, \\?\ and \\.\
            (Some(server), Some(share), rest) if !share.is_empty() && !matches!(server, "" | "?" | ".") => (format!("\\\\{server}\\{share}\\"), rest.unwrap_or("").to_owned()),
            _ => return bad("write network paths as \\\\server\\share\\file"),
        }
    } else if text.len() >= 3 && text.as_bytes()[0].is_ascii_alphabetic() && &text[1..].chars().take(2).collect::<String>() == ":\\" {
        (text[..3].to_uppercase(), text[3..].to_owned())
    } else {
        return bad("write the full path, e.g. C:\\Data\\file.txt");
    };
    let mut out = PathBuf::from(&root);
    for name in root.trim_matches('\\').split('\\').skip(1).chain(rest.split('\\')) {
        if name == ".." {
            return bad("\"..\" is not allowed");
        }
        if name.chars().any(|c| c < ' ' || "<>:\"|?*".contains(c)) {
            return bad("it contains a character that file names cannot have");
        }
    }
    for name in rest.split('\\').filter(|n| !matches!(*n, "" | ".")) {
        if name.ends_with(['.', ' ']) {
            return bad("names cannot end with a dot or space");
        }
        let stem = name.split('.').next().unwrap_or_default().trim_end().to_uppercase();
        let numbered = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n));
        if matches!(&*stem, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") || numbered("COM") || numbered("LPT") {
            return bad("it contains a name that Windows reserves for devices");
        }
        out.push(name);
    }
    Ok(out)
}

/// Follows all links in the part of the path that exists.
fn resolve(path: &Path) -> Result<PathBuf, String> {
    let mut at = path;
    loop {
        match fs::canonicalize(at) {
            Ok(real) => {
                let missing = path.strip_prefix(at).unwrap_or(Path::new(""));
                return Ok(if missing.as_os_str().is_empty() { real } else { real.join(missing) });
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if fs::symlink_metadata(at).is_ok() {
                    return Err(format!("{} is a link to something that does not exist.", display(at)));
                }
                at = at.parent().ok_or_else(|| format!("The drive or network folder of {} is not available.", display(path)))?;
            }
            Err(e) => return Err(explain("open", at, &e)),
        }
    }
}

/// Both paths are resolved, so their names have the same upper and lower case.
fn within(path: &Path, folder: &Path) -> bool {
    let mut parts = path.components();
    folder.components().all(|a| {
        parts.next().is_some_and(|b| match (a, b) {
            (Component::Prefix(a), Component::Prefix(b)) => a.as_os_str().eq_ignore_ascii_case(b.as_os_str()),
            (a, b) => a == b,
        })
    })
}

/// The usual form of a path, without `\\?\`.
pub fn display(path: &Path) -> String {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unusual_paths_are_refused() {
        for path in [
            "", "file.txt", "\\file.txt", "C:file.txt", "C:\\a\\..\\b", "C:/a/../b", "\\\\?\\C:\\a", "\\\\.\\PhysicalDrive0", "//./C:/a", "\\\\server",
            "\\\\server\\..\\x", "C:\\a:stream", "C:\\a.txt::$DATA", "C:\\nul", "C:\\a\\COM1.txt", "C:\\con .txt", "C:\\a.", "C:\\a \\b", "C:\\a*", "C:\\a\0b", "é:\\a",
        ] {
            assert!(parse(path).is_err(), "{path:?}");
        }
        assert_eq!(parse(" c:/a//./b/ "), Ok(PathBuf::from("C:\\a\\b")));
        assert_eq!(parse("\\\\server\\share\\a"), Ok(PathBuf::from("\\\\server\\share\\a")));
        assert_eq!(parse("C:\\common\\com10"), Ok(PathBuf::from("C:\\common\\com10")));
    }

    #[test]
    fn sites() {
        let ok = |site: &str, url: &str| {
            let access = Access { sites: vec![site.into()], ..Default::default() };
            Guard::new(access, Path::new("C:\\none")).check_site(&Url::parse(url).unwrap()).is_ok()
        };
        for (site, url) in [
            ("example.com", "https://example.com/a"), ("example.com", "http://EXAMPLE.com"), ("*.example.com", "wss://a.b.example.com"), ("localhost:8080", "ws://localhost:8080/x"),
            ("localhost:*", "http://localhost:99"), ("*", "http://10.0.0.1:5"), ("münchen.de", "https://xn--mnchen-3ya.de"), ("[::1]:90", "http://[::1]:90"), ("https://example.com/", "https://example.com"),
        ] {
            assert!(ok(site, url), "{site} {url}");
        }
        for (site, url) in [
            ("example.com", "https://a.example.com"), ("*.example.com", "https://example.com"), ("*.example.com", "https://badexample.com"), ("example.com", "https://example.com.evil.net"),
            ("example.com", "https://example.com@evil.net"), ("example.com", "https://example.com:8443"), ("localhost:8080", "http://localhost"), ("*.*", "http://a.b"), ("", "http://a.b"),
        ] {
            assert!(!ok(site, url), "{site} {url}");
        }
    }
}
