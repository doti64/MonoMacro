//! Runs, recordings and shortcuts: everything that works without a window.

use crate::events::{log_event, Events, LogLimit};
use crate::note;
use monomacro_core::actions::LogLevel;
use monomacro_core::control::Control;
use monomacro_core::debugger::{Debugger, PauseInfo, Resume};
use monomacro_core::engine::{Engine, RunResult, STACK_SIZE};
use monomacro_core::keys::parse_combo;
use monomacro_core::model::{Macro, RunStatus};
use monomacro_core::program::Program;
use monomacro_core::recorder::{RecordedStep, Recorder};
use monomacro_core::store::Store;
use monomacro_core::tasks::{Tasks, MAIN};
use monomacro_core::util::{mask_webhooks, new_id, text};
use monomacro_core::validate;
use monomacro_modules::{Modules, Webhooks};
use monomacro_win::hooks::{Event, Hooks};
use monomacro_win::host::{Output, SimulatedCursor, WindowsHost};
use monomacro_win::hotkeys::{Hotkey, Hotkeys};
use monomacro_win::{input, power, screen};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, OnceLock, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// A click on the app's own Stop button must not become part of the recording.
const STOP_CLICK: Duration = Duration::from_millis(380);

pub struct Core {
    pub store: Mutex<Store>,
    pub events: Events,
    pub webhooks: Arc<Webhooks>,
    hotkeys: OnceLock<Hotkeys>,
    run: Mutex<Option<ActiveRun>>,
    run_ended: Condvar,
    recording: Mutex<Recording>,
    backend: Mutex<Option<Json>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Real,
    Dry,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DebugOptions {
    breakpoints: Vec<String>,
    pause_at_start: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    macro_id: String,
    /// The editor's copy. Without it the stored macro is used.
    #[serde(rename = "macro")]
    mac: Option<Macro>,
    mode: Mode,
    source: String,
    debug: Option<DebugOptions>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    run_id: String,
    macro_id: String,
    pub macro_name: String,
    pub mode: Mode,
    source: String,
    /// Milliseconds since 1970.
    started_at: i64,
}

struct ActiveRun {
    info: RunInfo,
    control: Arc<Control>,
    debugger: Arc<Debugger>,
    tasks: Arc<Tasks>,
    started: Instant,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum DebugCommand {
    Resume(Resume),
    Pause {
        #[serde(rename = "type")]
        _kind: String,
    },
}

/// Which debugger shortcuts a run may use. A global shortcut takes the key away
/// from every other program, so they are only claimed when they are useful, and
/// never while a macro runs that presses the same key.
#[derive(Clone, Copy)]
struct Shortcuts {
    pause: bool,
    step: bool,
}

impl Shortcuts {
    fn of(mac: &Macro, source: &str) -> Shortcuts {
        let uses = |name: &str| {
            mac.all_scripts().flat_map(|(_, body)| &body.actions).any(|a| {
                a.bindings().any(|(key, _)| key == "key") || parse_combo(text(&a.params, "key", "")).is_some_and(|c| c.main().name == name)
            })
        };
        Shortcuts { pause: source != "home" && !uses("F7"), step: !uses("F10") }
    }
}

/// Sends what happens in a run to the UI.
struct RunOutput {
    core: Arc<Core>,
    run_id: String,
    /// One for all tasks of the run.
    limit: Arc<Mutex<LogLimit>>,
    task: (u64, Option<Arc<str>>),
}

impl RunOutput {
    fn send(&self, level: LogLevel, node: Option<&str>, message: &str, elapsed: Duration) {
        self.core.events.push(log_event(&self.run_id, self.task.1.as_deref(), level.name(), node, message, elapsed));
    }
}

impl Output for RunOutput {
    fn for_task(&self, id: u64, name: &Arc<str>) -> Self {
        RunOutput { core: self.core.clone(), run_id: self.run_id.clone(), limit: self.limit.clone(), task: (id, Some(name.clone())) }
    }

    fn node(&mut self, id: &Arc<str>, enter: bool) {
        self.core.events.node(self.task.0, id, enter);
    }

    fn wants_log(&mut self) -> bool {
        self.limit.lock().allow()
    }

    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String, elapsed: Duration) {
        let message = mask_webhooks(&message);
        let skipped = self.limit.lock().report();
        if let Some(skipped) = skipped {
            self.send(LogLevel::Warn, None, &skipped, elapsed);
        }
        if node.is_none() && level == LogLevel::Warn {
            note!("run {}: {message}", self.run_id);
        }
        self.send(level, node.map(|n| &**n), &message, elapsed);
    }
}

impl Core {
    pub fn new(store: Store) -> Arc<Core> {
        let core = Arc::new(Core {
            webhooks: Arc::new(Webhooks::open(store.dir())),
            store: Mutex::new(store),
            events: Events::default(),
            hotkeys: OnceLock::new(),
            run: Mutex::new(None),
            run_ended: Condvar::new(),
            recording: Mutex::default(),
            backend: Mutex::new(None),
        });
        let weak = Arc::downgrade(&core);
        let pressed = move |key| {
            if let Some(core) = weak.upgrade() {
                core.on_hotkey(key);
            }
        };
        let taken = |key: Hotkey| note!("{} is used by another program; trying again until it is free", key.name());
        match Hotkeys::start(pressed, taken) {
            Ok(hotkeys) => {
                hotkeys.set(&[Hotkey::Stop, Hotkey::Run]);
                let _ = core.hotkeys.set(hotkeys);
            }
            Err(e) => note!("global shortcuts are unavailable: {e}"),
        }
        core
    }

    /* ---- Shortcuts ---- */

    /// Runs on the shortcut thread, so F8 works even when the UI does not respond.
    fn on_hotkey(self: &Arc<Self>, key: Hotkey) {
        let action = match key {
            Hotkey::Stop => {
                self.stop_run();
                self.stop_recording(None);
                return;
            }
            Hotkey::Run => "run",
            Hotkey::Pause => "pause",
            Hotkey::Step => "step",
            Hotkey::StepOver => "step-over",
        };
        self.events.push(json!({ "type": "hotkey", "action": action }));
    }

    fn claim(&self, pause: bool, step: bool) {
        let mut wanted = vec![Hotkey::Stop, Hotkey::Run];
        if pause {
            wanted.push(Hotkey::Pause);
        }
        if step {
            wanted.extend([Hotkey::Step, Hotkey::StepOver]);
        }
        if let Some(hotkeys) = self.hotkeys.get() {
            hotkeys.set(&wanted);
        }
    }

    /* ---- Runs ---- */

    pub fn active_run(&self) -> Option<RunInfo> {
        self.run.lock().as_ref().map(|r| r.info.clone())
    }

    pub fn start_run(self: &Arc<Self>, request: RunRequest) -> Result<String, String> {
        const BUSY: &str = "A macro is already running. Stop it before starting another.";
        if self.run.lock().is_some() {
            return Err(BUSY.into());
        }
        let mac = match request.mac {
            Some(mac) => mac,
            None => self.store.lock().get(&request.macro_id).cloned().ok_or("The macro could not be found. It may have been deleted.")?,
        };
        if mac.id != request.macro_id {
            return Err("The macro data does not match the requested macro.".into());
        }
        if let Some(problem) = validate::errors(&mac).into_iter().next() {
            return Err(problem.message);
        }
        if !mac.body.actions.iter().any(|a| a.enabled) {
            return Err("All steps are disabled. Enable at least one step to run the macro.".into());
        }

        let info = RunInfo {
            run_id: new_id("run"),
            macro_id: request.macro_id,
            macro_name: mac.name.clone(),
            mode: request.mode,
            source: request.source,
            started_at: chrono::Utc::now().timestamp_millis(),
        };
        let control = Arc::new(Control::default());
        let cursor: Option<SimulatedCursor> = (request.mode == Mode::Dry).then(Default::default);
        let shortcuts = Shortcuts::of(&mac, &info.source);
        let started = Instant::now();
        let debug = request.debug.unwrap_or_default();
        let debugger = Arc::new_cyclic(|weak: &Weak<Debugger>| {
            let (core, run_id, cursor, me) = (self.clone(), info.run_id.clone(), cursor.clone(), weak.clone());
            let on_pause = move |pause: &PauseInfo| core.on_pause(&run_id, pause, started, &me, cursor.as_ref());
            let (core, run_id, me) = (self.clone(), info.run_id.clone(), weak.clone());
            let on_resume = move || {
                let Some(debugger) = me.upgrade() else { return };
                let stepping = debugger.stepping();
                let paused = debugger.paused_time().as_millis() as u64;
                core.events.push(json!({ "type": "resumed", "runId": run_id, "stepping": stepping, "pausedMs": paused }));
                core.claim(shortcuts.pause, stepping && shortcuts.step);
            };
            Debugger::new(control.clone(), debug.breakpoints, debug.pause_at_start, Box::new(on_pause), Box::new(on_resume))
        });

        let core = self.clone();
        let tasks = Tasks::new(&control, Some(Box::new(move |list| core.events.tasks(list))));
        {
            let mut run = self.run.lock();
            if run.is_some() {
                return Err(BUSY.into());
            }
            *run = Some(ActiveRun { info: info.clone(), control: control.clone(), debugger: debugger.clone(), tasks: tasks.clone(), started });
            let mut event = json!(info);
            event["type"] = "started".into();
            self.events.push(event);
            self.claim(shortcuts.pause, false);
        }
        note!("run {} started: \"{}\" ({:?}, from {})", info.run_id, info.macro_name, info.mode, info.source);

        let core = self.clone();
        let run_id = info.run_id.clone();
        let spawned = std::thread::Builder::new().name("macro".into()).stack_size(STACK_SIZE).spawn(move || {
            let result = core.execute(&mac, &info, control, debugger, tasks, cursor);
            core.end_run(&info, result);
        });
        if let Err(e) = spawned {
            self.run.lock().take();
            self.claim(false, false);
            self.events.push(json!({ "type": "aborted" }));
            return Err(format!("The macro could not be started: {e}"));
        }
        Ok(run_id)
    }

    fn execute(
        self: &Arc<Self>,
        mac: &Macro,
        info: &RunInfo,
        control: Arc<Control>,
        debugger: Arc<Debugger>,
        tasks: Arc<Tasks>,
        cursor: Option<SimulatedCursor>,
    ) -> RunResult {
        let started = Instant::now();
        // A bug in one run must not take the app down with it.
        let result = catch_unwind(AssertUnwindSafe(|| {
            let program = Program::compile(mac);
            let output = RunOutput { core: self.clone(), run_id: info.run_id.clone(), limit: Arc::new(Mutex::new(LogLimit::new())), task: (MAIN, None) };
            let modules = {
                let store = self.store.lock();
                let (access, dir) = (store.access(), store.dir().to_owned());
                drop(store);
                let webhooks = self.webhooks.clone();
                Modules::new(&control, access, &dir, Box::new(move |id| webhooks.address(id)), cursor.is_some())
            };
            let mut host = WindowsHost::new(control.clone(), debugger.clone(), output, modules, cursor);
            Engine::new(&program, &mut host, &control, Some(&debugger)).with_tasks(tasks).run()
        }));
        result.unwrap_or_else(|panic| {
            let text = panic.downcast_ref::<String>().map(String::as_str).or_else(|| panic.downcast_ref::<&str>().copied());
            RunResult {
                status: RunStatus::Error,
                error: Some(format!("Internal error: {}", text.unwrap_or("unknown"))),
                failed_node_id: None,
                duration_ms: started.elapsed().as_millis() as f64,
                steps: 0,
                repeats: 0,
            }
        })
    }

    fn end_run(&self, info: &RunInfo, result: RunResult) {
        note!(
            "run {} ended: {:?}{} after {} s, {} steps, {} repeats",
            info.run_id,
            result.status,
            result.error.as_ref().map(|e| format!(" ({e})")).unwrap_or_default(),
            (result.duration_ms / 1000.0).round(),
            result.steps,
            result.repeats
        );
        if let Err(e) = self.store.lock().record_run(&info.macro_id, result.status) {
            note!("run statistics were not saved: {e}");
        }
        let mut event = json!(info);
        event["type"] = "finished".into();
        event["result"] = json!(result);
        let mut run = self.run.lock();
        *run = None;
        self.claim(false, false);
        self.events.push(event);
        self.run_ended.notify_all();
    }

    fn on_pause(&self, run_id: &str, pause: &PauseInfo, started: Instant, debugger: &Weak<Debugger>, cursor: Option<&SimulatedCursor>) {
        let paused = debugger.upgrade().map_or(Duration::ZERO, |d| d.paused_time());
        let mut state = json!(pause);
        state["elapsedMs"] = json!(started.elapsed().saturating_sub(paused).as_millis() as u64);
        let cursor = cursor.map_or_else(|| input::cursor().ok(), |c| Some(*c.lock()));
        state["cursor"] = cursor.map_or(Json::Null, |(x, y)| json!({ "x": x, "y": y }));
        self.events.push(json!({ "type": "paused", "runId": run_id, "state": state }));
        self.claim(true, true);
    }

    /// Asks the active run to stop; the `finished` event follows.
    pub fn stop_run(&self) {
        let control = self.run.lock().as_ref().map(|r| r.control.clone());
        if let Some(control) = control {
            control.stop();
        }
    }

    /// Stops one task of the active run.
    pub fn stop_task(&self, id: u64) {
        let tasks = self.run.lock().as_ref().map(|r| r.tasks.clone());
        if let Some(tasks) = tasks {
            tasks.stop_one(id);
        }
    }

    /// Stops the active run and waits until it let go of all keys.
    pub fn stop_run_and_wait(&self, time: Duration) {
        self.stop_run();
        let deadline = Instant::now() + time;
        let mut run = self.run.lock();
        while run.is_some() && !self.run_ended.wait_until(&mut run, deadline).timed_out() {}
    }

    fn debugger(&self) -> Option<Arc<Debugger>> {
        self.run.lock().as_ref().map(|r| r.debugger.clone())
    }

    pub fn debug(&self, command: DebugCommand) {
        let Some(debugger) = self.debugger() else { return };
        match command {
            DebugCommand::Resume(command) => {
                debugger.resume(command);
            }
            DebugCommand::Pause { .. } => debugger.request_pause(),
        }
    }

    pub fn set_breakpoints(&self, ids: Vec<String>) {
        if let Some(debugger) = self.debugger() {
            debugger.set_breakpoints(ids);
        }
    }

    /// One line about long runs, for the app log.
    pub fn heartbeat(&self) {
        let run = self.run.lock().as_ref().map(|r| (r.info.macro_name.clone(), r.started.elapsed()));
        if let Some((name, time)) = run {
            let (memory, handles) = power::usage();
            note!("\"{name}\" has been running for {:.1} h; app uses {memory} MiB, {handles} handles", time.as_secs_f64() / 3600.0);
        }
    }

    /* ---- Recording ---- */

    pub fn record_state(&self) -> Json {
        self.recording.lock().state()
    }

    pub fn start_recording(self: &Arc<Self>) -> Json {
        let mut recording = self.recording.lock();
        if recording.active.is_some() {
            return json!({ "ok": true, "state": recording.state() });
        }
        if self.run.lock().is_some() {
            return json!({ "ok": false, "error": "Stop the running macro before recording.", "state": recording.state() });
        }
        match self.begin_recording() {
            Ok(active) => {
                recording.problem = None;
                recording.active = Some(active);
            }
            Err(e) => recording.problem = Some(e),
        }
        let state = recording.state();
        self.events.push(json!({ "type": "record-state", "state": state }));
        match &recording.problem {
            None => json!({ "ok": true, "state": state }),
            Some(e) => json!({ "ok": false, "error": e, "state": state }),
        }
    }

    fn begin_recording(self: &Arc<Self>) -> Result<ActiveRecording, String> {
        let (events, received) = mpsc::channel();
        let session = new_id("rec");
        let hooks = Hooks::start(events)?;
        let (core, id) = (self.clone(), session.clone());
        let (cutoff, stopped) = mpsc::channel();
        let worker = std::thread::Builder::new()
            .name("recorder".into())
            .spawn(move || convert(&received, &stopped, |steps| core.send_steps(&id, steps)))
            .map_err(|e| e.to_string())?;
        Ok(ActiveRecording { session, hooks, worker, cutoff })
    }

    fn send_steps(&self, session: &str, steps: Vec<RecordedStep>) {
        if !steps.is_empty() {
            self.events.push(json!({ "type": "record-steps", "sessionId": session, "steps": steps }));
        }
    }

    /// `drop_last`: ignore gestures that ended within this time.
    fn stop_recording(&self, drop_last: Option<Duration>) {
        let mut recording = self.recording.lock();
        let Some(active) = recording.active.take() else { return };
        let _ = active.cutoff.send(drop_last.and_then(|t| Instant::now().checked_sub(t)));
        // Ends the event channel, and with it the worker.
        drop(active.hooks);
        if active.worker.join().is_err() {
            recording.problem = Some("The recorder failed unexpectedly.".into());
        }
        self.events.push(json!({ "type": "record-state", "state": recording.state() }));
    }

    pub fn stop_recording_from_ui(&self) {
        self.stop_recording(Some(STOP_CLICK));
    }

    /* ---- Status ---- */

    pub fn backend_status(&self, refresh: bool) -> Json {
        let mut cached = self.backend.lock();
        if refresh || cached.is_none() {
            let entry = |result: Result<String, String>| match result {
                Ok(detail) => json!({ "ok": true, "detail": detail }),
                Err(detail) => json!({ "ok": false, "detail": detail }),
            };
            let input = input::cursor()
                .map(|_| "SendInput ready — real mouse & keyboard input available.".into())
                .map_err(|e| format!("Windows does not accept input at the moment (error {}).", e.0));
            let screen = screen::pixel(0, 0)
                .map(|[r, g, b]| format!("Screen pixel reads ready (top-left pixel is rgb {r}, {g}, {b})."))
                .map_err(|_| "The screen cannot be read at the moment.".into());
            let recorder = Hooks::start(mpsc::channel().0).map(|_| "Global input hooks ready — recording is available.".into());
            *cached = Some(json!({ "input": entry(input), "screen": entry(screen), "recorder": entry(recorder) }));
        }
        cached.clone().unwrap_or_default()
    }
}

#[derive(Default)]
struct Recording {
    active: Option<ActiveRecording>,
    problem: Option<String>,
}

struct ActiveRecording {
    session: String,
    hooks: Hooks,
    worker: JoinHandle<()>,
    cutoff: mpsc::Sender<Option<Instant>>,
}

impl Recording {
    fn state(&self) -> Json {
        let session = self.active.as_ref().map(|a| &a.session);
        let backend = if self.problem.is_some() { "unavailable" } else { "hooks" };
        let mut state = json!({ "active": session.is_some(), "sessionId": session, "backend": backend });
        if let Some(problem) = &self.problem {
            state["message"] = problem.as_str().into();
        }
        state
    }
}

/// Turns input into steps until the hooks are gone.
fn convert(input: &mpsc::Receiver<Event>, stopped: &mpsc::Receiver<Option<Instant>>, send: impl Fn(Vec<RecordedStep>)) {
    let start = Instant::now();
    let millis = |t: Instant| t.saturating_duration_since(start).as_millis() as u64;
    let mut recorder = Recorder::default();
    loop {
        match input.recv_timeout(Duration::from_millis(80)) {
            Ok((raw, time)) => send(recorder.feed(raw, millis(time))),
            Err(RecvTimeoutError::Timeout) => send(recorder.tick(millis(Instant::now()))),
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    let cutoff = stopped.try_recv().ok().flatten();
    send(recorder.finish(cutoff.map(millis)));
}
