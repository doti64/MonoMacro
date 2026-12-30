//! The `.mmacro` file format: reading, checking and writing.
//! See `docs/FILE_FORMAT.md`.

use crate::actions;
use crate::condition::normalize_hex;
use crate::expr::{variable_name_error, Value, ValueType};
use crate::flow;
use crate::model::*;
use crate::util::{js_round, new_id, now_iso, take_chars, Params};
use serde::Serialize;
use serde_json::{Map, Value as Json};
use std::collections::{HashMap, HashSet};

const DEFAULT_ICON: &str = "terminal";
const DEFAULT_COLOR: &str = "#2ee6a6";
const ICONS: &[&str] = &[
    "terminal", "crosshair", "target", "swords", "gamepad", "zap", "bot", "repeat", "timer", "flame", "shield", "trophy", "skull", "gem",
    "rocket", "ghost", "heart-pulse", "cpu", "layers", "activity", "compass", "wand", "dice", "crown",
];
const ASSET_TYPES: &[&str] = &["image/png", "image/jpeg", "text/plain", "text/markdown", "text/csv", "application/json"];
const MAX_ASSET_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ASSETS_BYTES: u64 = 10 * 1024 * 1024;
const MAX_NAME: usize = 60;

type Raw = Map<String, Json>;

/* ---- Writing ---- */

/// Whether a macro uses anything that version 1 of the format does not know.
fn needs_format_2(m: &Macro) -> bool {
    let e = &m.entry;
    let empty = m.scripts.is_empty() && m.operations.is_empty() && m.variables.is_empty() && m.assets.is_empty();
    !(empty && e.inputs.is_empty() && e.outputs.is_empty() && e.variables.is_empty() && e.name == "Main" && e.description.is_empty())
        || m.body.actions.iter().any(|a| {
            a.bindings.is_some()
                || ["script.", "custom.", "var.", "file.", "http.", "ws.", "screen.", "image.", "discord.", "vision.", "color.", "memory.", "task."].iter().any(|p| a.kind.starts_with(p))
                || a.kind == "system.asset"
                || a.params.get("condition").and_then(|c| c.get("type")).and_then(Json::as_str) == Some("expr")
        })
}

/// Writes a macro file. Macros that only use what version 1 knows are written
/// as version 1, so that older versions of MonoMacro can open them.
pub fn serialize_file(m: &Macro) -> Result<String, String> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Envelope {
        format: &'static str,
        version: u64,
        app: String,
        exported_at: String,
        #[serde(rename = "macro")]
        content: Json,
    }
    let mut content = serde_json::to_value(m).map_err(|e| e.to_string())?;
    let mut version = FILE_VERSION;
    if let (false, Json::Object(map)) = (needs_format_2(m), &mut content) {
        version = 1;
        map.retain(|key, _| !matches!(key.as_str(), "entry" | "scripts" | "operations" | "variables" | "assets"));
    }
    let app = format!("{APP_NAME} {}", env!("CARGO_PKG_VERSION"));
    serde_json::to_string_pretty(&Envelope { format: FILE_FORMAT, version, app, exported_at: now_iso(), content }).map_err(|e| e.to_string())
}

pub fn safe_file_name(name: &str, fallback: &str) -> String {
    let kept: String = name.chars().filter(|c| !(*c < ' ' && !c.is_whitespace()) && !"<>:\"/\\|?*".contains(*c)).collect();
    let line = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    let short = take_chars(&line, 80);
    let clean = short.trim_end_matches(['.', ' ']);
    if clean.is_empty() { fallback } else { clean }.to_owned()
}

pub fn normalize_tag(tag: &str) -> String {
    let words = tag.trim().trim_start_matches('#').split_whitespace().collect::<Vec<_>>();
    take_chars(&words.join("-").to_lowercase(), 24)
}

/* ---- Reading ---- */

pub struct Parsed {
    pub mac: Macro,
    pub warnings: Vec<String>,
}

/// Reads the content of a `.mmacro` file. Errors are meant for the user.
pub fn parse_file(text: &str) -> Result<Parsed, String> {
    let data: Json = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("The file is not valid JSON ({e})."))?;
    let Json::Object(data) = data else { return Err("The file does not contain a MonoMacro document.".into()) };
    let format = data.get("format");
    if format.and_then(Json::as_str) != Some(FILE_FORMAT) {
        let shown = match format {
            Some(Json::String(s)) => s.clone(),
            None | Some(Json::Null) => "unknown".into(),
            Some(other) => other.to_string(),
        };
        return Err(format!("Unsupported file format \"{shown}\" — expected format \"monomacro\"."));
    }
    let version = data.get("version").and_then(Json::as_f64).filter(|v| *v >= 1.0 && v.fract() == 0.0);
    let Some(version) = version else { return Err("The file has a missing or invalid format version.".into()) };
    if version > FILE_VERSION as f64 {
        return Err(format!(
            "This file was created with format version {version}, but this version of MonoMacro supports up to version {FILE_VERSION}."
        ));
    }
    sanitize(data.get("macro").unwrap_or(&Json::Null), Some(version as u64))
}

fn str_of<'a>(raw: &'a Raw, key: &str) -> &'a str {
    raw.get(key).and_then(Json::as_str).unwrap_or("")
}
fn num_of(raw: &Raw, key: &str, fallback: f64) -> f64 {
    crate::util::num(raw, key, fallback)
}
fn flag_of(raw: &Raw, key: &str) -> bool {
    raw.get(key) == Some(&Json::Bool(true))
}
fn list<'a>(raw: &'a Raw, key: &str) -> &'a [Json] {
    raw.get(key).and_then(Json::as_array).map_or(&[], Vec::as_slice)
}
fn records<'a>(raw: &'a Raw, key: &str) -> impl Iterator<Item = &'a Raw> {
    list(raw, key).iter().filter_map(Json::as_object)
}
fn date_of(raw: &Raw, key: &str) -> Option<String> {
    let text = raw.get(key)?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(text).ok().map(|_| text.to_owned())
}

/// Checks and completes untrusted macro data. Fails only when it is unusable.
/// Data in the library has no version number; it is recognised by its content.
pub fn sanitize(input: &Json, version: Option<u64>) -> Result<Parsed, String> {
    let Json::Object(raw) = input else { return Err("The macro data is not an object.".into()) };
    if !raw.get("actions").is_some_and(Json::is_array) {
        return Err("The macro has no \"actions\" list.".into());
    }
    let empty = Raw::new();
    let object = |key: &str| raw.get(key).and_then(Json::as_object).unwrap_or(&empty);
    // Version 2 added scripts, custom operations, variables and assets. The steps
    // of a version 1 macro are its main script.
    let has_project = version.unwrap_or(if raw.get("entry").is_some_and(Json::is_object) { 2 } else { 1 }) >= 2;
    let project = if has_project { raw } else { &empty };

    let mut c = Checker::default();
    let mut tags: Vec<String> = Vec::new();
    for tag in list(raw, "tags").iter().filter_map(Json::as_str).map(normalize_tag) {
        if !tag.is_empty() && !tags.contains(&tag) && tags.len() < 12 {
            tags.push(tag);
        }
    }
    let or = |text: &str, fallback: &str| if text.is_empty() { fallback.to_owned() } else { text.to_owned() };
    let icon = str_of(raw, "icon");
    let now = now_iso();
    let settings = object("settings");
    let stats = object("stats");

    let body = c.body(raw);
    let entry_raw = if has_project { object("entry") } else { &empty };
    let entry = c.info(entry_raw, DEFAULT_ENTRY_ID.into(), "Main");
    let mut scripts = c.scripts(project, "scripts", "s", "Script");
    let mut operations = c.scripts(project, "operations", "o", "Operation");
    for s in &mut scripts {
        s.owner = None;
    }
    for o in &mut operations {
        // Older files have no owners. Their operations go to the main script.
        let owner = o.owner.take().filter(|id| scripts.iter().any(|s| s.info.id == *id));
        o.owner = Some(owner.unwrap_or_else(|| entry.id.clone()));
    }
    let mac = Macro {
        id: match str_of(raw, "id").trim() {
            "" => new_id("m"),
            id => id.into(),
        },
        name: or(&take_chars(str_of(raw, "name").trim(), 120), "Imported macro"),
        description: take_chars(str_of(raw, "description"), 5000),
        icon: if ICONS.contains(&icon) { icon } else { DEFAULT_ICON }.into(),
        icon_color: normalize_hex(str_of(raw, "iconColor")).unwrap_or_else(|| DEFAULT_COLOR.into()),
        tags,
        folder_id: raw.get("folderId").and_then(Json::as_str).map(str::to_owned),
        favorite: flag_of(raw, "favorite"),
        created_at: date_of(raw, "createdAt").unwrap_or_else(|| now.clone()),
        updated_at: date_of(raw, "updatedAt").unwrap_or(now),
        settings: Settings {
            repeat: js_round(num_of(settings, "repeat", 1.0)).clamp(0.0, 1_000_000.0),
            repeat_delay_ms: js_round(num_of(settings, "repeatDelayMs", 0.0)).clamp(0.0, 3_600_000.0),
        },
        entry,
        scripts,
        operations,
        variables: c.variables(project, "variables", &mut HashSet::new()),
        assets: c.assets(project),
        body,
        stats: Stats {
            runs: js_round(num_of(stats, "runs", 0.0)).max(0.0) as u64,
            last_run_at: date_of(stats, "lastRunAt"),
            last_run_status: stats.get("lastRunStatus").and_then(|s| serde_json::from_value(s.clone()).ok()),
        },
    };
    Ok(Parsed { mac, warnings: dedupe(c.warnings) })
}

fn dedupe(warnings: Vec<String>) -> Vec<String> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for w in warnings {
        match counts.iter_mut().find(|(m, _)| *m == w) {
            Some((_, n)) => *n += 1,
            None => counts.push((w, 1)),
        }
    }
    counts.into_iter().map(|(m, n)| if n > 1 { format!("{m} (×{n})") } else { m }).collect()
}

/// Ids have to be unique in the whole macro, so they are collected here.
#[derive(Default)]
struct Checker {
    warnings: Vec<String>,
    actions: HashSet<String>,
    scripts: HashSet<String>,
}

impl Checker {
    fn warn(&mut self, message: String) {
        self.warnings.push(message);
    }

    fn body(&mut self, raw: &Raw) -> Body {
        let mut groups: Vec<Group> = Vec::new();
        for g in records(raw, "groups") {
            let id = match str_of(g, "id") {
                "" => new_id("g"),
                id => id.to_owned(),
            };
            if groups.iter().any(|x| x.id == id) {
                continue;
            }
            let title = match str_of(g, "title").trim() {
                "" => "Group",
                title => title,
            };
            groups.push(Group {
                id,
                title: take_chars(title, 60),
                color: normalize_hex(str_of(g, "color")).unwrap_or_else(|| "#4f8cff".into()),
                collapsed_simple: flag_of(g, "collapsedSimple"),
                collapsed_advanced: flag_of(g, "collapsedAdvanced"),
            });
        }

        // Ids that were changed because another script already uses them.
        let mut renamed: HashMap<String, String> = HashMap::new();
        let mut own: HashSet<String> = HashSet::new();
        let (mut unknown, mut fixed) = (0, 0);
        let mut list_out: Vec<Action> = Vec::new();
        for (i, entry) in list(raw, "actions").iter().enumerate() {
            let Json::Object(entry) = entry else {
                self.warn(format!("Skipped action #{}: not an object.", i + 1));
                continue;
            };
            let kind = str_of(entry, "type").trim();
            if kind.is_empty() {
                self.warn(format!("Skipped action #{}: missing type.", i + 1));
                continue;
            }
            let mut id = match str_of(entry, "id") {
                "" => new_id("a"),
                id => id.to_owned(),
            };
            if self.actions.contains(&id) {
                let fresh = new_id("a");
                if !own.contains(&id) {
                    renamed.insert(id, fresh.clone());
                }
                id = fresh;
                fixed += 1;
            }
            own.insert(id.clone());
            self.actions.insert(id.clone());
            unknown += usize::from(actions::find(kind).is_none());

            let mut params = actions::defaults(kind);
            if let Some(given) = entry.get("params").and_then(Json::as_object) {
                params.extend(given.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
            let bindings: Params = entry
                .get("bindings")
                .and_then(Json::as_object)
                .into_iter()
                .flatten()
                .filter(|(_, v)| v.is_string())
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let none = Raw::new();
            let pos = entry.get("pos").and_then(Json::as_object).unwrap_or(&none);
            let index = i as f64;
            let (label, note) = (str_of(entry, "label").trim(), str_of(entry, "note"));
            list_out.push(Action {
                id,
                kind: kind.into(),
                params,
                bindings: (!bindings.is_empty()).then_some(bindings),
                enabled: entry.get("enabled") != Some(&Json::Bool(false)),
                order: num_of(entry, "order", index),
                pos: Vec2 { x: num_of(pos, "x", 80.0 + (index % 4.0) * 40.0), y: num_of(pos, "y", 80.0 + index * 40.0) },
                collapsed: Some(flag_of(entry, "collapsed")),
                group_id: Some(str_of(entry, "groupId").to_owned()).filter(|id| groups.iter().any(|g| g.id == *id)),
                label: (!label.is_empty()).then(|| take_chars(label, 120)),
                note: (!note.trim().is_empty()).then(|| take_chars(note, 5000)),
            });
        }
        if fixed > 0 {
            self.warn(format!("Re-assigned {fixed} duplicate action id(s)."));
        }
        if unknown > 0 {
            self.warn(format!("{unknown} step(s) use action types that are not installed. They are kept but will fail if executed."));
        }

        let connections = self.connections(raw, &list_out, &renamed);
        let connections = flow::normalize(&mut list_out, &connections);
        groups.retain(|g| list_out.iter().any(|a| a.group_id.as_ref() == Some(&g.id)));
        let none = Raw::new();
        let view = raw.get("view").and_then(|v| v.get("advanced")).and_then(Json::as_object).unwrap_or(&none);
        Body {
            actions: list_out,
            connections,
            groups,
            view: View {
                advanced: AdvancedView {
                    pan_x: num_of(view, "panX", 48.0),
                    pan_y: num_of(view, "panY", 48.0),
                    zoom: num_of(view, "zoom", 1.0).clamp(0.25, 3.0),
                },
            },
        }
    }

    fn connections(&mut self, raw: &Raw, steps: &[Action], renamed: &HashMap<String, String>) -> Vec<Connection> {
        let kinds: HashMap<&str, &str> = steps.iter().map(|a| (a.id.as_str(), a.kind.as_str())).collect();
        let (mut outputs, mut inputs) = (HashSet::new(), HashSet::new());
        let mut kept = Vec::new();
        let mut dropped = 0;
        for c in list(raw, "connections") {
            let Json::Object(c) = c else {
                dropped += 1;
                continue;
            };
            let id = |key: &str| {
                let id = str_of(c, key);
                renamed.get(id).map_or(id, String::as_str).to_owned()
            };
            let (from, port, to) = (id("from"), str_of(c, "fromPort").to_owned(), id("to"));
            let known = kinds.get(from.as_str()).is_some_and(|kind| actions::def(kind).has_output(&port)) && kinds.contains_key(to.as_str());
            let key = format!("{from}:{port}");
            if !known || from == to || outputs.contains(&key) || inputs.contains(&to) {
                dropped += 1;
                continue;
            }
            outputs.insert(key.clone());
            inputs.insert(to.clone());
            kept.push(Connection { id: key, from, from_port: port, to });
        }
        if dropped > 0 {
            self.warn(format!("Removed {dropped} invalid or conflicting connection(s)."));
        }
        kept
    }

    fn scripts(&mut self, raw: &Raw, key: &str, prefix: &str, fallback: &str) -> Vec<Script> {
        let owner = |s: &Raw| Some(str_of(s, "owner").trim().to_owned()).filter(|o| !o.is_empty());
        records(raw, key).map(|s| Script { info: self.info(s, new_id(prefix), fallback), body: self.body(s), owner: owner(s), keep_input: flag_of(s, "keepInput") }).collect()
    }

    fn info(&mut self, raw: &Raw, fresh: String, fallback: &str) -> ScriptInfo {
        let wanted = str_of(raw, "id").trim();
        let id = if !wanted.is_empty() && !self.scripts.contains(wanted) {
            wanted.to_owned()
        } else {
            if !wanted.is_empty() {
                self.warn("Re-assigned a duplicate script id.".into());
            }
            if self.scripts.contains(&fresh) { new_id("s") } else { fresh }
        };
        self.scripts.insert(id.clone());
        let mut names = HashSet::new();
        let name = take_chars(str_of(raw, "name").trim(), MAX_NAME);
        ScriptInfo {
            id,
            name: if name.is_empty() { fallback.into() } else { name },
            description: take_chars(str_of(raw, "description"), 5000),
            inputs: self.variables(raw, "inputs", &mut names),
            outputs: self.variables(raw, "outputs", &mut names),
            variables: self.variables(raw, "variables", &mut names),
        }
    }

    fn variables(&mut self, raw: &Raw, key: &str, names: &mut HashSet<String>) -> Vec<Variable> {
        let mut out: Vec<Variable> = Vec::new();
        for v in records(raw, key) {
            let name = str_of(v, "name").to_owned();
            if variable_name_error(&name).is_some() || !names.insert(name.clone()) {
                self.warn(format!("Removed variable \"{name}\": the name is invalid or used twice."));
                continue;
            }
            let id = unique_id(str_of(v, "id"), "v", |id| out.iter().any(|x| x.id == id));
            let kind = match str_of(v, "type") {
                "text" => ValueType::Text,
                "boolean" => ValueType::Boolean,
                "image" => ValueType::Image,
                _ => ValueType::Number,
            };
            let value = v.get("value").and_then(Value::from_json).and_then(|v| v.convert(kind).ok());
            out.push(Variable { id, name, kind, value: value.unwrap_or_else(|| Value::default_of(kind)) });
        }
        out
    }

    fn assets(&mut self, raw: &Raw) -> Vec<Asset> {
        let mut out: Vec<Asset> = Vec::new();
        let mut total = 0;
        for a in records(raw, "assets") {
            let name = match take_chars(str_of(a, "name").trim(), MAX_NAME) {
                n if n.is_empty() => "Asset".into(),
                n => n,
            };
            let (data, mime) = (str_of(a, "data"), str_of(a, "mime"));
            let digits = data.strip_suffix("==").or_else(|| data.strip_suffix('=')).unwrap_or(data);
            let size = (data.len() as u64 * 3 / 4).saturating_sub((data.len() - digits.len()) as u64);
            let valid = ASSET_TYPES.contains(&mime)
                && data.len() % 4 == 0
                && digits.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
            if !valid || size > MAX_ASSET_BYTES || total + size > MAX_ASSETS_BYTES {
                let why = if valid { "it is too large" } else { "its data is damaged or of an unsupported type" };
                self.warn(format!("Removed asset \"{name}\": {why}."));
                continue;
            }
            total += size;
            let id = unique_id(str_of(a, "id"), "x", |id| out.iter().any(|x| x.id == id));
            out.push(Asset { id, name, mime: mime.into(), size, data: data.into() });
        }
        out
    }
}

fn unique_id(wanted: &str, prefix: &str, taken: impl Fn(&str) -> bool) -> String {
    if wanted.is_empty() || taken(wanted) {
        new_id(prefix)
    } else {
        wanted.to_owned()
    }
}
