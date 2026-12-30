//! What the user interface can ask for. Names match `src/bridge.ts`.

use crate::core::{Core, DebugCommand, RunInfo, RunRequest};
use crate::events::Batch;
use crate::window;
use monomacro_modules::Webhook;
use monomacro_core::io;
use monomacro_core::model::{Folder, Macro};
use monomacro_core::modules::Area;
use monomacro_core::store::{atomic_write, Recovery, Settings};
use monomacro_core::templates::NewMacro;
use monomacro_win::{pick, screen, select};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value as Json};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

type App<'a> = State<'a, Arc<Core>>;

pub struct Paths {
    pub data: PathBuf,
}

#[tauri::command(async)]
pub fn app_info(paths: State<Paths>) -> Json {
    json!({
        "name": "MonoMacro",
        "version": env!("CARGO_PKG_VERSION"),
        "tauri": tauri::VERSION,
        "webview": tauri::webview_version().unwrap_or_default(),
        "rust": env!("MONOMACRO_RUSTC"),
        "platform": std::env::consts::OS,
        "dataDir": paths.data,
    })
}

#[tauri::command(async)]
pub fn app_theme(window: WebviewWindow, theme: String) {
    let _ = window.set_background_color(Some(window::background(&theme)));
}

#[tauri::command(async)]
pub fn app_flush_done(closing: State<window::Closing>) {
    closing.flushed();
}

/* ---- Events ---- */

#[tauri::command(async)]
pub fn events_start(app: App) -> u64 {
    // A page that has just loaded knows nothing about a recording that is still active.
    app.stop_recording_from_ui();
    app.events.start()
}

#[tauri::command]
pub async fn events_next(app: App<'_>, after: u64, node_version: u64) -> Result<Batch, ()> {
    Ok(app.events.next(after, node_version).await)
}

/* ---- Library ---- */

#[tauri::command(async)]
pub fn macros_list(app: App) -> Json {
    json!(app.store.lock().list())
}

#[tauri::command(async)]
pub fn macros_get(app: App, id: String) -> Option<Macro> {
    app.store.lock().get(&id).cloned()
}

#[tauri::command(async)]
pub fn macros_save(app: App, mac: Macro) -> Result<Json, String> {
    let saved = app.store.lock().save(mac)?;
    Ok(json!({ "updatedAt": saved.updated_at, "stats": saved.stats }))
}

#[tauri::command(async)]
pub fn macros_create(app: App, input: NewMacro) -> Result<Macro, String> {
    app.store.lock().create(input)
}

#[tauri::command(async)]
pub fn macros_remove(app: App, id: String) -> Result<(), String> {
    app.store.lock().delete(&id)
}

#[tauri::command(async)]
pub fn macros_duplicate(app: App, id: String) -> Result<Option<Macro>, String> {
    app.store.lock().duplicate(&id)
}

#[tauri::command(async)]
pub fn folders_list(app: App) -> Vec<Folder> {
    app.store.lock().folders().to_vec()
}

#[tauri::command(async)]
pub fn folders_add(app: App, name: String) -> Result<Vec<Folder>, String> {
    app.store.lock().add_folder(&name).map(<[_]>::to_vec)
}

#[tauri::command(async)]
pub fn folders_rename(app: App, id: String, name: String) -> Result<Vec<Folder>, String> {
    app.store.lock().rename_folder(&id, &name).map(<[_]>::to_vec)
}

#[tauri::command(async)]
pub fn folders_remove(app: App, id: String) -> Result<Vec<Folder>, String> {
    app.store.lock().remove_folder(&id).map(<[_]>::to_vec)
}

#[tauri::command(async)]
pub fn recovery_get(app: App) -> Option<Recovery> {
    app.store.lock().recovery()
}

#[tauri::command(async)]
pub fn recovery_write(app: App, mac: Json) -> Result<(), String> {
    app.store.lock().write_recovery(&mac)
}

#[tauri::command(async)]
pub fn recovery_clear(app: App) {
    app.store.lock().clear_recovery();
}

#[tauri::command(async)]
pub fn settings_get(app: App) -> Settings {
    app.store.lock().settings()
}

#[tauri::command(async)]
pub fn settings_update(app: App, patch: Map<String, Json>) -> Result<Settings, String> {
    app.store.lock().update_settings(patch)
}

/* ---- Webhooks ---- */

/// Only ids and names; the addresses never go back to the interface.
#[tauri::command(async)]
pub fn webhooks_list(app: App) -> Vec<Webhook> {
    app.webhooks.list()
}

#[tauri::command(async)]
pub fn webhooks_save(app: App, name: String, address: String) -> Result<Webhook, String> {
    app.webhooks.save(&name, &address)
}

#[tauri::command(async)]
pub fn webhooks_remove(app: App, id: String) -> Result<(), String> {
    app.webhooks.remove(&id)
}

/* ---- Files ---- */

#[derive(Default, Serialize)]
pub struct Exported {
    canceled: bool,
    paths: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl Exported {
    fn nothing(error: Option<&str>) -> Exported {
        Exported { canceled: true, error: error.map(str::to_owned), ..Default::default() }
    }
}

#[tauri::command(async)]
pub fn files_import(app: App, window: WebviewWindow) -> Json {
    let picked = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Import macros")
        .add_filter("MonoMacro macros", &["mmacro", "json"])
        .add_filter("All files", &["*"])
        .blocking_pick_files();
    let paths: Vec<PathBuf> = picked.into_iter().flatten().filter_map(|p| p.into_path().ok()).collect();
    if paths.is_empty() {
        return json!({ "canceled": true, "macros": [], "warnings": [], "errors": [] });
    }
    let files = paths.iter().map(|p| {
        let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
        (name, std::fs::read_to_string(p).map_err(|e| format!("could not read the file ({e}).")))
    });
    let result = app.store.lock().import(files.collect());
    json!({ "canceled": false, "macros": result.macros, "warnings": result.warnings, "errors": result.errors })
}

fn save_dialog(app: &AppHandle, window: &WebviewWindow, title: &str, name: &str, filters: &[(&str, &str)]) -> Option<PathBuf> {
    let mut dialog = window.dialog().file().set_parent(window).set_title(title).set_file_name(name);
    for (label, extension) in filters {
        dialog = dialog.add_filter(*label, &[*extension]);
    }
    if let Ok(folder) = app.path().document_dir() {
        dialog = dialog.set_directory(folder);
    }
    dialog.blocking_save_file()?.into_path().ok()
}

fn write_one(path: PathBuf, content: Result<String, String>) -> Exported {
    match content.and_then(|c| atomic_write(&path, c.as_bytes())) {
        Ok(()) => Exported { paths: vec![path], ..Default::default() },
        Err(e) => Exported { error: Some(format!("Could not write the file: {e}")), ..Default::default() },
    }
}

#[tauri::command(async)]
pub fn files_export(app: AppHandle, window: WebviewWindow, macros: Vec<Macro>) -> Exported {
    if let [mac] = &macros[..] {
        let name = format!("{}.mmacro", io::safe_file_name(&mac.name, "macro"));
        return match save_dialog(&app, &window, "Export macro", &name, &[("MonoMacro macro", "mmacro")]) {
            Some(path) => write_one(path, io::serialize_file(mac)),
            None => Exported::nothing(None),
        };
    }
    if macros.is_empty() {
        return Exported::nothing(Some("Nothing to export."));
    }
    let title = format!("Export {} macros to folder", macros.len());
    let folder = window.dialog().file().set_parent(&window).set_title(title).blocking_pick_folder();
    let Some(folder) = folder.and_then(|p| p.into_path().ok()) else { return Exported::nothing(None) };
    let mut out = Exported::default();
    for mac in &macros {
        let base = io::safe_file_name(&mac.name, "macro");
        let names = std::iter::once(format!("{base}.mmacro")).chain((2..).map(|n| format!("{base} ({n}).mmacro")));
        let Some(path) = names.map(|n| folder.join(n)).find(|p| !p.exists()) else { continue };
        match io::serialize_file(mac).and_then(|text| atomic_write(&path, text.as_bytes())) {
            Ok(()) => out.paths.push(path),
            Err(e) => {
                out.error = Some(format!("Could not write all files: {e}"));
                break;
            }
        }
    }
    out
}

#[tauri::command(async)]
pub fn files_pick_folder(window: WebviewWindow) -> Option<PathBuf> {
    window.dialog().file().set_parent(&window).set_title("Allow a folder for macros").blocking_pick_folder()?.into_path().ok()
}

/// The program file of an application, for the memory permissions.
#[tauri::command(async)]
pub fn files_pick_app(window: WebviewWindow) -> Option<PathBuf> {
    let dialog = window.dialog().file().set_parent(&window).set_title("Approve an application for memory access").add_filter("Applications", &["exe"]);
    dialog.blocking_pick_file()?.into_path().ok()
}

#[tauri::command(async)]
pub fn files_save_log(app: AppHandle, window: WebviewWindow, name: String, text: String) -> Exported {
    if text.is_empty() {
        return Exported::nothing(Some("The log is empty."));
    }
    let name = format!("{}.txt", io::safe_file_name(&name, "run log"));
    match save_dialog(&app, &window, "Save run log", &name, &[("Text file", "txt"), ("Log file", "log")]) {
        Some(path) => write_one(path, Ok(text)),
        None => Exported::nothing(None),
    }
}

/* ---- Screen ---- */

/// An image that a macro captures, as in the settings of the step.
#[derive(Deserialize)]
#[serde(tag = "area", rename_all = "lowercase")]
pub enum Captured {
    Full,
    Monitor { monitor: u32 },
    Region { x: i32, y: i32, width: i32, height: i32 },
}

/// The user clicks a pixel while the window is out of the way. `None` if cancelled.
#[tauri::command(async)]
pub fn screen_pick(app: App, handle: AppHandle, window: WebviewWindow) -> Result<Option<Json>, String> {
    if app.active_run().is_some() || app.record_state()["active"] == true {
        return Err("Stop the running macro or recording first.".into());
    }
    let own = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let result = pick::pick(move || select::step_aside(own));
    window::focus(&handle);
    Ok(result?.map(|p| {
        let [r, g, b] = p.rgb;
        json!({ "x": p.x, "y": p.y, "color": format!("#{r:02x}{g:02x}{b:02x}") })
    }))
}

/// The user draws a box while the window is out of the way. It counts from the
/// corner of `image`, or in the coordinates of the mouse steps. `None` if cancelled.
#[tauri::command(async)]
pub fn screen_select(app: App, handle: AppHandle, window: WebviewWindow, image: Option<Captured>) -> Result<Option<Json>, String> {
    if app.active_run().is_some() || app.record_state()["active"] == true {
        return Err("Stop the running macro or recording first.".into());
    }
    let image = match image {
        None => None,
        Some(image) => {
            let area = match image {
                Captured::Full => Area::Full,
                Captured::Monitor { monitor } => Area::Monitor(monitor.max(1)),
                Captured::Region { x, y, width, height } => Area::Region { x, y, width, height },
            };
            Some(screen::locate(area).ok_or("The captured area is outside the screen.")?)
        }
    };
    let own = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let result = select::select(move || select::step_aside(own));
    window::focus(&handle);
    let Some(mut place) = result? else { return Ok(None) };
    if let Some(image) = image {
        place = select::inside(place, image).ok_or("The box is outside the captured image.")?;
    }
    let (x, y, width, height) = place;
    Ok(Some(json!({ "x": x, "y": y, "width": width, "height": height })))
}

/* ---- Runs and recording ---- */

#[tauri::command(async)]
pub fn run_start(app: App, request: RunRequest) -> Json {
    match app.start_run(request) {
        Ok(id) => json!({ "ok": true, "runId": id }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

#[tauri::command(async)]
pub fn run_stop(app: App) {
    app.stop_run();
}

#[tauri::command(async)]
pub fn run_stop_task(app: App, id: u64) {
    app.stop_task(id);
}

#[tauri::command(async)]
pub fn run_debug(app: App, command: DebugCommand) {
    app.debug(command);
}

#[tauri::command(async)]
pub fn run_breakpoints(app: App, ids: Vec<String>) {
    app.set_breakpoints(ids);
}

#[tauri::command(async)]
pub fn run_active(app: App) -> Option<RunInfo> {
    app.active_run()
}

#[tauri::command(async)]
pub fn record_start(app: App) -> Json {
    app.start_recording()
}

#[tauri::command(async)]
pub fn record_stop(app: App) {
    app.stop_recording_from_ui();
}

#[tauri::command(async)]
pub fn record_state(app: App) -> Json {
    app.record_state()
}

#[tauri::command(async)]
pub fn backend_status(app: App, refresh: bool) -> Json {
    app.backend_status(refresh)
}
