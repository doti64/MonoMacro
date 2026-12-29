//! What macros may reach outside of MonoMacro. The user decides this in the
//! settings. It is not part of a macro, so an imported macro cannot bring its
//! own permissions.

use crate::util::{take_chars, text};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};

/// Every level includes the ones before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Read,
    /// Create files and folders, and append to files.
    Write,
    /// Also replace, move and delete.
    Full,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FolderGrant {
    pub path: String,
    pub access: Level,
}

/// Permissions are fixed for the duration of a run.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Access {
    /// Full access to every file, whatever `folders` says.
    pub all_files: bool,
    pub folders: Vec<FolderGrant>,
    /// `example.com`, `*.example.com` (all subdomains), `host:8080` or `*`.
    pub sites: Vec<String>,
}

const MAX_ENTRIES: usize = 200;

pub(crate) fn read_folders(raw: &Map<String, Json>) -> Vec<FolderGrant> {
    let list = raw.get("allowedFolders").and_then(Json::as_array).into_iter().flatten();
    let mut out: Vec<FolderGrant> = Vec::new();
    for entry in list.filter_map(Json::as_object).take(MAX_ENTRIES) {
        let path = text(entry, "path", "").trim();
        // Anything unclear gets the lowest level.
        let access = match text(entry, "access", "") {
            "full" => Level::Full,
            "write" => Level::Write,
            _ => Level::Read,
        };
        if !path.is_empty() && !out.iter().any(|f| f.path.to_lowercase() == path.to_lowercase()) {
            out.push(FolderGrant { path: path.into(), access });
        }
    }
    out
}

pub(crate) fn read_sites(raw: &Map<String, Json>) -> Vec<String> {
    let list = raw.get("allowedSites").and_then(Json::as_array).into_iter().flatten();
    let mut out: Vec<String> = Vec::new();
    for site in list.filter_map(Json::as_str).take(MAX_ENTRIES) {
        let site = take_chars(site.trim(), 260).to_lowercase();
        if !site.is_empty() && !out.contains(&site) {
            out.push(site);
        }
    }
    out
}
