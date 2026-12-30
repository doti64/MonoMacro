//! The library on disk: macros, folders, settings and the recovery draft.
//!
//! Every document is its own file and is replaced atomically, so a crash or
//! power loss leaves either the old or the new version, never a broken one.

use crate::access::{self, Access, FolderGrant, MemoryAccess};
use crate::io;
use crate::model::{Folder, Macro, RunStatus, Stats};
use crate::templates::{self, NewMacro};
use crate::util::{js_round, new_id, now_iso, take_chars};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value as Json};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Replaces a file. The previous version stays intact when anything fails.
pub fn atomic_write(file: &Path, content: &[u8]) -> Result<(), String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = file.with_extension(format!("{}.{n}.tmp", std::process::id()));
    let write = || -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut f = File::create(&tmp)?;
        f.write_all(content)?;
        f.sync_all()?;
        drop(f);
        // Virus scanners and indexers can lock the target for a moment.
        let mut wait = 10;
        loop {
            match fs::rename(&tmp, file) {
                Err(_) if wait < 1000 => {
                    std::thread::sleep(Duration::from_millis(wait));
                    wait *= 2;
                }
                result => return result,
            }
        }
    };
    write().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Could not save {}: {e}", file.display())
    })
}

fn read_json(file: &Path) -> Result<Json, String> {
    let bytes = fs::read(file).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: String,
    pub accent: String,
    pub grid_size: u32,
    pub snap_to_grid: bool,
    pub show_grid: bool,
    pub show_minimap: bool,
    pub confirm_delete: bool,
    pub recent_ids: Vec<String>,
    /// See `access`.
    pub allow_all_files: bool,
    pub allowed_folders: Vec<FolderGrant>,
    pub allowed_sites: Vec<String>,
    pub allow_memory: bool,
    pub memory_apps: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings::read(&Map::new())
    }
}

impl Settings {
    fn read(raw: &Map<String, Json>) -> Settings {
        let on = |key: &str| raw.get(key).and_then(Json::as_bool).unwrap_or(true);
        let accent = crate::util::text(raw, "accent", "");
        let hex = accent.len() == 7 && accent.starts_with('#') && accent[1..].bytes().all(|b| b.is_ascii_hexdigit());
        let recent = raw.get("recentIds").and_then(Json::as_array).into_iter().flatten();
        Settings {
            theme: if crate::util::text(raw, "theme", "") == "light" { "light" } else { "dark" }.into(),
            accent: if hex { accent.to_lowercase() } else { "#2ee6a6".into() },
            grid_size: js_round(crate::util::num(raw, "gridSize", 20.0)).clamp(8.0, 100.0) as u32,
            snap_to_grid: on("snapToGrid"),
            show_grid: on("showGrid"),
            show_minimap: on("showMinimap"),
            confirm_delete: on("confirmDelete"),
            // Only if it is certain that the user wants this.
            allow_all_files: raw.get("allowAllFiles") == Some(&Json::Bool(true)),
            allowed_folders: access::read_folders(raw),
            allowed_sites: access::read_sites(raw),
            allow_memory: raw.get("allowMemory") == Some(&Json::Bool(true)),
            memory_apps: access::read_apps(raw),
            recent_ids: recent.filter_map(Json::as_str).take(24).map(str::to_owned).collect(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    macro_id: String,
    saved_at: String,
    draft: Macro,
    saved: Macro,
}

#[derive(Default, Serialize)]
pub struct Imported {
    pub macros: Vec<Macro>,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
}

pub struct Store {
    dir: PathBuf,
    macros: BTreeMap<String, Macro>,
    folders: Vec<Folder>,
    settings: Settings,
    /// Problems found while loading.
    pub warnings: Vec<String>,
}

impl Store {
    /// Opens the library. On the very first start it is filled with a copy of
    /// `legacy` (the library of MonoMacro 1) if there is one, else with examples.
    pub fn open(dir: &Path, legacy: Option<&Path>) -> Result<Store, String> {
        let mut store =
            Store { dir: dir.into(), macros: BTreeMap::new(), folders: Vec::new(), settings: Settings::default(), warnings: Vec::new() };
        fs::create_dir_all(dir.join("macros")).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        store.clean_up();
        let first_start = !dir.join(".seeded").exists();
        store.load(dir);
        if first_start {
            if store.macros.is_empty() {
                store.first_start(legacy)?;
            }
            atomic_write(&dir.join(".seeded"), now_iso().as_bytes())?;
        }
        Ok(store)
    }

    /// Removes temporary files left behind by a crash.
    fn clean_up(&self) {
        for dir in [self.dir.clone(), self.dir.join("macros"), self.dir.join("recovery")] {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                if entry.path().extension().is_some_and(|e| e == "tmp") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }

    fn first_start(&mut self, legacy: Option<&Path>) -> Result<(), String> {
        if let Some(legacy) = legacy {
            self.load(legacy);
        }
        if self.macros.is_empty() && self.folders.is_empty() {
            return self.seed();
        }
        for mac in self.macros.values() {
            self.write(mac)?;
        }
        self.save_folders()?;
        self.save_settings()
    }

    fn load(&mut self, dir: &Path) {
        let mut read = |name: &str| -> Option<Json> {
            let file = dir.join(name);
            if !file.exists() {
                return None;
            }
            read_json(&file).map_err(|e| self.warnings.push(format!("{name} could not be read: {e}"))).ok()
        };
        let folders = read("folders.json").unwrap_or_default();
        if let Some(Json::Object(raw)) = read("settings.json") {
            self.settings = Settings::read(&raw);
        }
        let folders = folders.as_array().or_else(|| folders.get("folders")?.as_array()).cloned().unwrap_or_default();
        self.folders.clear();
        for f in folders {
            let text = |key: &str| f.get(key).and_then(Json::as_str);
            if let (Some(id), Some(name)) = (text("id"), text("name")) {
                if !self.folders.iter().any(|x| x.id == id) {
                    let created_at = text("createdAt").map_or_else(now_iso, str::to_owned);
                    self.folders.push(Folder { id: id.into(), name: take_chars(name, 60), created_at });
                }
            }
        }
        let files = match fs::read_dir(dir.join("macros")) {
            Ok(files) => files,
            Err(e) => {
                self.warnings.push(format!("macros folder could not be read: {e}"));
                return;
            }
        };
        for path in files.flatten().map(|f| f.path()).filter(|p| p.extension().is_some_and(|e| e == "json")) {
            // The file name is the source of truth for the id.
            let id = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            match read_json(&path).and_then(|raw| io::sanitize(&raw, None)) {
                Ok(parsed) => {
                    if !parsed.warnings.is_empty() {
                        self.warnings.push(format!("{id}.json: {}", parsed.warnings.join(" ")));
                    }
                    self.macros.insert(id.clone(), Macro { id, ..parsed.mac });
                }
                Err(e) => self.warnings.push(format!("{id}.json could not be loaded: {e}")),
            }
        }
    }

    fn seed(&mut self) -> Result<(), String> {
        let folder = new_id("f");
        self.folders = vec![Folder { id: folder.clone(), name: "Getting started".into(), created_at: now_iso() }];
        self.save_folders()?;
        let samples = [
            (
                "autoclicker",
                "Auto Clicker",
                "Clicks the left mouse button 10 times with a short randomised pause. Turn on \"Move cursor first\" in the Click step to aim it.",
                "target",
                "#4f8cff",
                ["combat", "clicks"],
            ),
            (
                "lootgrabber",
                "Loot & Branch Demo",
                "Shows loops, If/Else branches and logging. Pixel coordinates are examples — use the screen picker in the inspector to aim them at your game.",
                "gem",
                "#f2b34c",
                ["farming", "example"],
            ),
            (
                "afk",
                "AFK Tapper",
                "Loops forever, tapping Space every 2 seconds (±0.5 s). Press F8 or Stop to end the run.",
                "ghost",
                "#c77dff",
                ["afk", "example"],
            ),
        ];
        for (i, (template, name, description, icon, color, tags)) in samples.into_iter().enumerate() {
            let mut mac = templates::create(NewMacro {
                name: Some(name.into()),
                description: Some(description.into()),
                icon: Some(icon.into()),
                icon_color: Some(color.into()),
                tags: Some(tags.map(str::to_owned).into()),
                folder_id: Some(folder.clone()),
                favorite: Some(i == 0),
                template: Some(template.into()),
            });
            let stamp = chrono::Utc::now() - chrono::Duration::hours(3 - i as i64);
            mac.created_at = stamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            mac.updated_at = mac.created_at.clone();
            self.put(mac)?;
        }
        Ok(())
    }

    /* ---- Macros ---- */

    fn macro_file(&self, id: &str) -> PathBuf {
        // Ids are generated, but never let one point outside the folder.
        let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
        self.dir.join("macros").join(format!("{safe}.json"))
    }

    fn write(&self, mac: &Macro) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(mac).map_err(|e| e.to_string())?;
        atomic_write(&self.macro_file(&mac.id), &text)
    }

    fn put(&mut self, mac: Macro) -> Result<Macro, String> {
        self.write(&mac)?;
        self.macros.insert(mac.id.clone(), mac.clone());
        Ok(mac)
    }

    pub fn list(&self) -> Vec<&Macro> {
        self.macros.values().collect()
    }

    pub fn get(&self, id: &str) -> Option<&Macro> {
        self.macros.get(id)
    }

    /// Saves an edited macro. Run statistics belong to the store: the editor's
    /// copy may be older than the last run.
    pub fn save(&mut self, mut mac: Macro) -> Result<Macro, String> {
        if mac.id.is_empty() {
            return Err("The macro has no id.".into());
        }
        if let Some(stored) = self.macros.get(&mac.id) {
            mac.stats = stored.stats.clone();
        }
        mac.updated_at = now_iso();
        self.put(mac)
    }

    pub fn create(&mut self, mut input: NewMacro) -> Result<Macro, String> {
        input.folder_id = input.folder_id.filter(|id| self.folders.iter().any(|f| f.id == *id));
        self.put(templates::create(input))
    }

    pub fn delete(&mut self, id: &str) -> Result<(), String> {
        let file = self.macro_file(id);
        if file.exists() {
            fs::remove_file(&file).map_err(|e| format!("Could not delete the macro: {e}"))?;
        }
        self.macros.remove(id);
        if self.read_recovery().is_some_and(|(macro_id, ..)| macro_id == id) {
            self.clear_recovery();
        }
        if self.settings.recent_ids.iter().any(|x| x == id) {
            self.settings.recent_ids.retain(|x| x != id);
            self.save_settings()?;
        }
        Ok(())
    }

    pub fn duplicate(&mut self, id: &str) -> Result<Option<Macro>, String> {
        let Some(source) = self.macros.get(id) else { return Ok(None) };
        let copy = Macro {
            id: new_id("m"),
            name: take_chars(&format!("{} copy", source.name), 120),
            favorite: false,
            created_at: now_iso(),
            updated_at: now_iso(),
            stats: Stats::default(),
            ..source.clone()
        };
        self.put(copy).map(Some)
    }

    /// Does not touch `updated_at`: running a macro must not reorder the library.
    pub fn record_run(&mut self, id: &str, status: RunStatus) -> Result<(), String> {
        let Some(mac) = self.macros.get(id) else { return Ok(()) };
        let stats = Stats { runs: mac.stats.runs + 1, last_run_at: Some(now_iso()), last_run_status: Some(status) };
        self.put(Macro { stats, ..mac.clone() }).map(drop)
    }

    /* ---- Folders ---- */

    fn save_folders(&self) -> Result<(), String> {
        atomic_write(&self.dir.join("folders.json"), &serde_json::to_vec_pretty(&self.folders).map_err(|e| e.to_string())?)
    }

    pub fn folders(&self) -> &[Folder] {
        &self.folders
    }

    fn folder_name(&self, name: &str, except: &str) -> Result<String, String> {
        let clean = take_chars(name.trim(), 60);
        if clean.is_empty() {
            return Err("Folder name cannot be empty.".into());
        }
        if self.folders.iter().any(|f| f.id != except && f.name.to_lowercase() == clean.to_lowercase()) {
            return Err(format!("A folder named \"{clean}\" already exists."));
        }
        Ok(clean)
    }

    pub fn add_folder(&mut self, name: &str) -> Result<&[Folder], String> {
        let name = self.folder_name(name, "")?;
        self.folders.push(Folder { id: new_id("f"), name, created_at: now_iso() });
        self.save_folders()?;
        Ok(&self.folders)
    }

    pub fn rename_folder(&mut self, id: &str, name: &str) -> Result<&[Folder], String> {
        let name = self.folder_name(name, id)?;
        self.folders.iter_mut().find(|f| f.id == id).ok_or("That folder no longer exists.")?.name = name;
        self.save_folders()?;
        Ok(&self.folders)
    }

    /// Macros in the folder become unfiled.
    pub fn remove_folder(&mut self, id: &str) -> Result<&[Folder], String> {
        self.folders.retain(|f| f.id != id);
        self.save_folders()?;
        let inside: Vec<Macro> = self.macros.values().filter(|m| m.folder_id.as_deref() == Some(id)).cloned().collect();
        for mac in inside {
            self.put(Macro { folder_id: None, ..mac })?;
        }
        Ok(&self.folders)
    }

    /* ---- Settings ---- */

    fn save_settings(&self) -> Result<(), String> {
        atomic_write(&self.dir.join("settings.json"), &serde_json::to_vec_pretty(&self.settings).map_err(|e| e.to_string())?)
    }

    pub fn settings(&self) -> Settings {
        let mut settings = self.settings.clone();
        settings.recent_ids.retain(|id| self.macros.contains_key(id));
        settings
    }

    pub fn update_settings(&mut self, patch: Map<String, Json>) -> Result<Settings, String> {
        if let Json::Object(mut raw) = json!(self.settings) {
            raw.extend(patch);
            self.settings = Settings::read(&raw);
        }
        self.save_settings()?;
        Ok(self.settings())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// What macros may do outside of MonoMacro.
    pub fn access(&self) -> Access {
        let s = &self.settings;
        Access {
            all_files: s.allow_all_files,
            folders: s.allowed_folders.clone(),
            sites: s.allowed_sites.clone(),
            memory: MemoryAccess { enabled: s.allow_memory, apps: s.memory_apps.clone() },
        }
    }

    /* ---- Recovery draft ---- */

    fn recovery_file(&self) -> PathBuf {
        self.dir.join("recovery").join("autosave.json")
    }

    fn read_recovery(&self) -> Option<(String, String, Macro)> {
        let raw = read_json(&self.recovery_file()).ok()?;
        let id = raw.get("macroId")?.as_str()?.to_owned();
        let saved_at = raw.get("savedAt").and_then(Json::as_str).map_or_else(now_iso, str::to_owned);
        let mac = io::sanitize(raw.get("draft")?, None).ok()?.mac;
        Some((id.clone(), saved_at, Macro { id, ..mac }))
    }

    pub fn write_recovery(&self, mac: &Json) -> Result<(), String> {
        let id = mac.get("id").and_then(Json::as_str).unwrap_or_default();
        let text = json!({ "macroId": id, "savedAt": now_iso(), "draft": mac }).to_string();
        atomic_write(&self.recovery_file(), text.as_bytes())
    }

    pub fn clear_recovery(&self) {
        let _ = fs::remove_file(self.recovery_file());
    }

    /// The unsaved draft, if it differs from the stored macro.
    pub fn recovery(&self) -> Option<Recovery> {
        let (macro_id, saved_at, draft) = self.read_recovery()?;
        let Some(saved) = self.macros.get(&macro_id).cloned() else {
            // The macro was deleted, so the draft is meaningless.
            self.clear_recovery();
            return None;
        };
        let same = Macro { updated_at: saved.updated_at.clone(), stats: saved.stats.clone(), ..draft.clone() } == saved;
        (!same).then_some(Recovery { macro_id, saved_at, draft, saved })
    }

    /* ---- Import ---- */

    /// Adds files (name, content) to the library.
    pub fn import(&mut self, files: Vec<(String, Result<String, String>)>) -> Imported {
        let mut out = Imported::default();
        for (name, text) in files {
            match text.and_then(|t| io::parse_file(&t)).and_then(|parsed| self.import_one(&name, parsed, &mut out.warnings)) {
                Ok(mac) => out.macros.push(mac),
                Err(e) => out.errors.push(format!("{name}: {e}")),
            }
        }
        out
    }

    fn import_one(&mut self, file: &str, parsed: io::Parsed, warnings: &mut Vec<String>) -> Result<Macro, String> {
        let mut mac = parsed.mac;
        warnings.extend(parsed.warnings.iter().map(|w| format!("{file}: {w}")));
        // Two ids can differ and still share a file name.
        if self.macros.contains_key(&mac.id) || self.macro_file(&mac.id).exists() {
            mac.id = new_id("m");
            mac.name = take_chars(&format!("{} (imported)", mac.name), 120);
            mac.favorite = false;
            warnings.push(format!("{file}: a macro with this id already exists — imported as \"{}\".", mac.name));
        }
        mac.folder_id = mac.folder_id.filter(|id| self.folders.iter().any(|f| f.id == *id));
        mac.created_at = now_iso();
        mac.updated_at = now_iso();
        mac.stats = Stats::default();
        self.put(mac)
    }
}
