//! The window: creating it, closing it and replacing it when the browser
//! engine behind it fails. Macros do not depend on it.

use crate::commands::Paths;
use crate::core::{Core, Mode};
use crate::note;
use parking_lot::Mutex;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::Duration;
use tauri::webview::{Color, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::ProcessFailedEventHandler;
use windows_core::Interface;

/// `--bg-2` of `src/styles/base.css`.
pub fn background(theme: &str) -> Color {
    if theme == "light" {
        Color(0xef, 0xf2, 0xf6, 0xff)
    } else {
        Color(0x0e, 0x12, 0x19, 0xff)
    }
}

/// State of the conversation with the UI when the window is closed.
#[derive(Default)]
pub struct Closing {
    busy: AtomicBool,
    done: Mutex<Option<Sender<()>>>,
}

impl Closing {
    /// The UI has saved everything.
    pub fn flushed(&self) {
        if let Some(done) = self.done.lock().take() {
            let _ = done.send(());
        }
    }
}

pub fn current(app: &AppHandle) -> Option<WebviewWindow> {
    app.webview_windows().into_values().next()
}

pub fn focus(app: &AppHandle) {
    if let Some(window) = current(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let label = format!("main-{}", COUNT.fetch_add(1, Ordering::Relaxed));
    let theme = app.state::<Arc<Core>>().store.lock().settings().theme;
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("MonoMacro")
        .inner_size(1500.0, 940.0)
        .min_inner_size(1180.0, 700.0)
        .prevent_overflow()
        .center()
        .decorations(false)
        .shadow(true)
        .visible(false)
        .background_color(background(&theme))
        // Steps are moved with HTML drag and drop, which this handler would swallow.
        .disable_drag_drop_handler()
        .zoom_hotkeys_enabled(false)
        .browser_accelerator_keys(cfg!(debug_assertions))
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https") {
                std::thread::spawn(move || monomacro_win::shell::open(url.as_str()));
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = window.show();
            }
        });
    if std::env::var_os("MONOMACRO_DATA_DIR").is_some() {
        builder = builder.data_directory(app.state::<Paths>().data.join("webview"));
    }
    let window = builder.build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            close(&handle);
        }
    });
    let handle = app.clone();
    window.with_webview(move |webview| {
        if let Err(e) = configure(&handle, &webview) {
            note!("the browser engine could not be configured: {e}");
        }
    })?;
    // Never leave an invisible app behind when the page does not load.
    let fallback = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        if !fallback.is_visible().unwrap_or(true) {
            note!("the user interface is slow to load");
            let _ = fallback.show();
        }
    });
    Ok(window)
}

fn configure(app: &AppHandle, webview: &tauri::webview::PlatformWebview) -> windows_core::Result<()> {
    let app = app.clone();
    // SAFETY: COM calls on the thread that owns the web view, with valid out pointers.
    unsafe {
        let core = webview.controller().CoreWebView2()?;
        if let Ok(settings) = core.Settings()?.cast::<ICoreWebView2Settings4>() {
            settings.SetIsGeneralAutofillEnabled(false)?;
            settings.SetIsPasswordAutosaveEnabled(false)?;
        }
        let handler = ProcessFailedEventHandler::create(Box::new(move |webview, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            note!("browser engine process failed (kind {})", kind.0);
            match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => replace(&app),
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
                    if let Some(webview) = webview {
                        webview.Reload()?;
                    }
                }
                // The engine restarts its other processes by itself.
                _ => {}
            }
            Ok(())
        }));
        let mut token = 0;
        core.add_ProcessFailed(&handler, &mut token)
    }
}

/// Opens a new window in place of one whose browser engine is gone.
fn replace(app: &AppHandle) {
    let app = app.clone();
    // Not from inside the engine's own callback.
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        let old = current(&app);
        let inner = app.clone();
        let _ = app.run_on_main_thread(move || {
            // The new one comes first: the app ends with its last window.
            match create(&inner) {
                Ok(_) => {
                    note!("the window was restored");
                    if let Some(old) = old {
                        let _ = old.destroy();
                    }
                }
                Err(e) => note!("the window could not be restored: {e}"),
            }
        });
    });
}

/// Lets the UI save, stops what is running, then ends the app.
fn close(app: &AppHandle) {
    let app = app.clone();
    let closing = app.state::<Closing>();
    if closing.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let core = app.state::<Arc<Core>>();
        let closing = app.state::<Closing>();
        if let Some(run) = core.active_run().filter(|r| r.mode == Mode::Real) {
            let mut dialog = app
                .dialog()
                .message(format!("\"{}\" is still running. Closing MonoMacro stops it.", run.macro_name))
                .title("Stop the macro and close?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Stop and close".into(), "Keep running".into()));
            if let Some(window) = current(&app) {
                dialog = dialog.parent(&window);
            }
            if !dialog.blocking_show() {
                closing.busy.store(false, Ordering::SeqCst);
                return;
            }
        }
        let (done, saved) = mpsc::channel();
        *closing.done.lock() = Some(done);
        core.events.push(json!({ "type": "flush" }));
        if saved.recv_timeout(Duration::from_millis(1600)).is_err() {
            note!("closing without an answer from the user interface");
        }
        core.stop_recording_from_ui();
        core.stop_run_and_wait(Duration::from_secs(4));
        note!("closed");
        app.exit(0);
    });
}
