// No console window next to the app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod core;
mod events;
mod logger;
mod window;

use commands::Paths;
use monomacro_core::store::Store;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Manager;

/// Overrides where the library is stored (tests, portable use).
const DATA_DIR: &str = "MONOMACRO_DATA_DIR";

fn main() {
    let custom = std::env::var_os(DATA_DIR).map(|dir| std::path::absolute(&dir).unwrap_or_else(|_| PathBuf::from(dir)));
    let mut builder = tauri::Builder::default();
    if custom.is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| window::focus(app)));
    }
    let result = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let data = match &custom {
                Some(dir) => dir.clone(),
                None => app.path().app_data_dir()?.join("data"),
            };
            logger::init(&data.join("logs"));
            note!("MonoMacro {} started", env!("CARGO_PKG_VERSION"));
            monomacro_win::power::disable_throttling();

            // The library of MonoMacro 1, copied on the first start.
            let legacy = if custom.is_none() { app.path().data_dir().ok().map(|d| d.join("monomacro").join("data")) } else { None };
            let store = Store::open(&data, legacy.as_deref().filter(|d| d.join("macros").is_dir()))?;
            for warning in &store.warnings {
                note!("library: {warning}");
            }

            let core = core::Core::new(store);
            let heartbeat = core.clone();
            std::thread::Builder::new().name("heartbeat".into()).spawn(move || loop {
                std::thread::sleep(Duration::from_secs(3600));
                heartbeat.heartbeat();
            })?;
            app.manage(core);
            app.manage(Paths { data });
            app.manage(window::Closing::default());
            window::create(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::app_theme,
            commands::app_flush_done,
            commands::events_start,
            commands::events_next,
            commands::macros_list,
            commands::macros_get,
            commands::macros_save,
            commands::macros_create,
            commands::macros_remove,
            commands::macros_duplicate,
            commands::folders_list,
            commands::folders_add,
            commands::folders_rename,
            commands::folders_remove,
            commands::recovery_get,
            commands::recovery_write,
            commands::recovery_clear,
            commands::settings_get,
            commands::settings_update,
            commands::webhooks_list,
            commands::webhooks_save,
            commands::webhooks_remove,
            commands::files_import,
            commands::files_export,
            commands::files_save_log,
            commands::files_pick_folder,
            commands::files_pick_app,
            commands::screen_select,
            commands::screen_pick,
            commands::run_start,
            commands::run_stop,
            commands::run_stop_task,
            commands::run_debug,
            commands::run_breakpoints,
            commands::run_active,
            commands::record_start,
            commands::record_stop,
            commands::record_state,
            commands::backend_status,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        note!("fatal: {e}");
        std::process::exit(1);
    }
}
