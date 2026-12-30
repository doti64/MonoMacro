//! Executes a compiled macro against a [`Host`].
//!
//! Memory use is constant while a macro runs: nothing accumulates per step,
//! repeat or loop iteration, and counters are 64 bit. Runs have no built-in
//! limit on steps or time.
//!
//! Tasks run on threads of their own with their own [`Host`] and local
//! variables; see [`crate::tasks`] for how they are kept apart.

use crate::actions::{self, Button, LogLevel, Op, TaskRequest};
use crate::control::Control;
use crate::debugger::{Check, Debugger, LoopFrame, PauseInfo, Paused, VariableSnapshot};
use crate::expr::{Env, Slot, Value};
use crate::keys::Key;
use crate::model::{Asset, RunStatus};
use crate::modules::{Call, Reply};
use crate::picture::Picture;
use crate::program::{ActionCode, CallCode, Computed, LoopCode, LoopMode, LoopSpec, Prepared, Program, Run, SlotDef, Source, Step, TaskCode, Test, Work};
use crate::util::{format_ms, mask_webhooks, js_number, js_round, thousands, truncate, Params};
use crate::tags::{self, RunInfo};
use crate::tasks::{Begin, End, Rest, Tasks, Ticket, Waited, MAIN, MAX_TASKS};
use chrono::{DateTime, FixedOffset};
use serde::Serialize;
use parking_lot::Mutex;
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

/// Why a host operation did not complete.
#[derive(Clone, Debug, PartialEq)]
pub enum Fault {
    Stopped,
    Failed(String),
}

impl<T: Into<String>> From<T> for Fault {
    fn from(message: T) -> Self {
        Fault::Failed(message.into())
    }
}

/// Creates the host of a task on the thread of the task.
pub type MakeHost<H> = Box<dyn FnOnce() -> H + Send>;

/// Everything a macro can do to, or learn from, the outside world.
pub trait Host {
    /// Run time so far, without the time spent paused.
    fn now(&self) -> Duration;
    /// Waits. Returns `Fault::Stopped` as soon as the run is stopped.
    fn sleep(&mut self, time: Duration) -> Result<(), Fault>;
    /// The local time now, or at a Unix time in seconds.
    fn local_time(&self, at: Option<f64>) -> Option<DateTime<FixedOffset>> {
        tags::local_time(at)
    }
    /// Called between steps, so that loops without waits stay well-behaved.
    fn breathe(&mut self) {}
    /// Uniform in 0..1.
    fn random(&mut self) -> f64;

    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), Fault>;
    fn mouse_button(&mut self, button: Button, down: bool) -> Result<(), Fault>;
    fn wheel(&mut self, delta: i32) -> Result<(), Fault>;
    fn key(&mut self, key: Key, down: bool) -> Result<(), Fault>;
    fn type_text(&mut self, text: &str, interval: Duration) -> Result<(), Fault>;
    fn cursor(&mut self) -> Result<(i32, i32), Fault>;
    fn pixel(&mut self, x: i32, y: i32) -> Result<[u8; 3], Fault>;
    fn open(&mut self, target: &str) -> Result<(), Fault>;
    fn copy_text(&mut self, text: &str) -> Result<(), Fault>;
    fn copy_image(&mut self, asset: &Asset) -> Result<(), Fault>;

    /// Carries out a step of the built-in modules with the images it uses.
    fn module(&mut self, step: &Arc<str>, call: &Call, images: &[Arc<Picture>]) -> Result<Reply, Fault> {
        let _ = (step, call, images);
        Err("This step is not available here.".into())
    }

    /// A step starts (`true`) or ends.
    fn node(&mut self, id: &Arc<str>, enter: bool);
    /// False when a log line would be thrown away, so it need not be built.
    fn wants_log(&mut self) -> bool {
        true
    }
    fn log(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: String);

    /// A host for a new task. `control` is its own stop signal; the clock and
    /// everything that the macro has open are the same.
    fn for_task(&self, id: u64, name: &Arc<str>, control: &Arc<Control>) -> Option<MakeHost<Self>>
    where
        Self: Sized,
    {
        let _ = (id, name, control);
        None
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub status: RunStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_node_id: Option<Arc<str>>,
    pub duration_ms: f64,
    pub steps: u64,
    pub repeats: u64,
}

/// Why execution unwinds.
enum Halt {
    Stopped,
    /// Already describes the step it belongs to.
    Failed { node: Option<Arc<str>>, message: String },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Signal {
    Normal,
    Break,
    Continue,
    Return,
    Stop,
}

struct Frame {
    script: usize,
    locals: Vec<Value>,
}

const MAX_DEPTH: usize = 256;
const MAX_LOG_LINE: usize = 4000;
/// Stack for the thread that calls [`Engine::run`]; enough for `MAX_DEPTH` nested blocks.
pub const STACK_SIZE: usize = 32 * 1024 * 1024;

pub struct Engine<'a, H: Host + 'static> {
    program: &'a Program,
    host: &'a mut H,
    control: &'a Arc<Control>,
    debugger: Option<&'a Debugger>,
    tasks: Option<Arc<Tasks>>,
}

/// What all tasks of a run share.
struct Common<'e> {
    program: &'e Program,
    debugger: Option<&'e Debugger>,
    tasks: Arc<Tasks>,
    /// Locked for a whole expression or assignment, so that `n = n + 1` counts right.
    shared: Mutex<Vec<Value>>,
    steps: AtomicU64,
    started: Option<DateTime<FixedOffset>>,
    started_after: Duration,
}

/// Runs the main script or a task.
struct Runner<'s, 'e: 's, 'h, H: Host + 'static> {
    common: &'e Common<'e>,
    program: &'e Program,
    scope: &'s thread::Scope<'s, 'e>,
    host: &'h mut H,
    id: u64,
    control: Arc<Control>,
    paused: Arc<AtomicBool>,
    /// Scripts being executed, main script first.
    frames: Vec<Frame>,
    /// Loops being executed, outermost first.
    loops: Vec<LoopFrame>,
    repeats: u64,
}

struct Scope<'e, H: Host> {
    host: &'e mut H,
    locals: &'e [Value],
    shared: &'e [Value],
    info: RunInfo<'e>,
    tasks: &'e Tasks,
}

impl<H: Host> Env for Scope<'_, H> {
    fn get(&self, slot: Slot) -> Option<Value> {
        match slot {
            Slot::Local(i) => self.locals.get(i).cloned(),
            Slot::Shared(i) => self.shared.get(i).cloned(),
            Slot::Tag(_) | Slot::Unknown => None,
        }
    }
    fn random(&mut self) -> f64 {
        self.host.random()
    }
    fn local_time(&self, at: Option<f64>) -> Option<DateTime<FixedOffset>> {
        self.host.local_time(at)
    }
    fn run_info(&self) -> RunInfo<'_> {
        self.info
    }
    fn task_running(&self, name: &str) -> bool {
        self.tasks.running(name)
    }
    fn tasks_running(&self) -> usize {
        self.tasks.count()
    }
}

fn millis(ms: f64) -> Duration {
    Duration::from_nanos((ms.max(0.0) * 1e6).round() as u64)
}

fn shorten(text: String, max: usize) -> String {
    if text.len() > max { truncate(&text, max) } else { text }
}

fn initial(defs: &[SlotDef]) -> Vec<Value> {
    defs.iter().map(|d| d.initial.clone()).collect()
}

/// Ends all tasks when the main script is done, even if it crashed.
struct StopTasks<'t>(&'t Tasks);

impl Drop for StopTasks<'_> {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl<'a, H: Host + 'static> Engine<'a, H> {
    pub fn new(program: &'a Program, host: &'a mut H, control: &'a Arc<Control>, debugger: Option<&'a Debugger>) -> Self {
        Engine { program, host, control, debugger, tasks: None }
    }

    /// Uses these tasks, so that others can watch and stop them.
    pub fn with_tasks(mut self, tasks: Arc<Tasks>) -> Self {
        self.tasks = Some(tasks);
        self
    }

    pub fn run(self) -> RunResult {
        let Engine { program, host, control, debugger, tasks } = self;
        let started = host.now();
        let common = Common {
            program,
            debugger,
            tasks: tasks.unwrap_or_else(|| Tasks::new(control, None)),
            shared: Mutex::new(initial(&program.shared)),
            steps: AtomicU64::new(0),
            started: host.local_time(None),
            started_after: started,
        };
        let (result, repeats) = thread::scope(|scope| {
            let _stop = StopTasks(&common.tasks);
            let (id, control, paused) = (MAIN, control.clone(), Arc::default());
            let mut runner = Runner { common: &common, program, scope, host: &mut *host, id, control, paused, frames: Vec::new(), loops: Vec::new(), repeats: 0 };
            (runner.run_all(), runner.repeats)
        });
        let (status, error, failed_node_id) = match (common.tasks.take_end(), result) {
            (Some(End::Done), _) => (RunStatus::Success, None, None),
            (Some(End::Failed { node, message }), _) => (RunStatus::Error, Some(message), node),
            (None, Ok(())) => (RunStatus::Success, None, None),
            (None, Err(_)) if control.stopped() => (RunStatus::Stopped, None, None),
            (None, Err(Halt::Stopped)) => (RunStatus::Stopped, None, None),
            (None, Err(Halt::Failed { node, message })) => (RunStatus::Error, Some(message), node),
        };
        let error = error.map(|message| mask_webhooks(&message).into_owned());
        let duration_ms = js_round(host.now().saturating_sub(started).as_secs_f64() * 1000.0);
        RunResult { status, error, failed_node_id, duration_ms, steps: common.steps.load(Ordering::Relaxed), repeats }
    }
}

impl<'s, 'e: 's, H: Host + 'static> Runner<'s, 'e, '_, H> {
    fn run_all(&mut self) -> Result<(), Halt> {
        if self.program.scripts[0].steps.is_empty() {
            return Err(Halt::Failed { node: None, message: "The macro has no actions to run.".into() });
        }
        let repeat = self.program.repeat;
        loop {
            self.check()?;
            self.repeats += 1;
            if self.run_script(0, Vec::new(), 0)?.0 == Signal::Stop {
                return Ok(());
            }
            self.breathe()?;
            if repeat != 0 && self.repeats >= repeat {
                return self.wait_for_rest();
            }
            self.sleep(self.program.repeat_delay)?;
        }
    }

    /// After the main script: lets the tasks finish that are meant to.
    fn wait_for_rest(&mut self) -> Result<(), Halt> {
        let quoted = |names: &[Arc<str>]| names.iter().map(|n| format!("\"{n}\"")).collect::<Vec<_>>().join(", ");
        if let Some(debugger) = self.common.debugger {
            debugger.task_ended(MAIN);
        }
        let names = self.common.tasks.main_done();
        if names.is_empty() {
            return Ok(());
        }
        self.note(LogLevel::Info, None, || format!("The main script is done. Waiting for {}.", quoted(&names)));
        match self.common.tasks.wait_rest() {
            Rest::Done => Ok(()),
            Rest::Stopped => Err(Halt::Stopped),
            Rest::Paused(names) => {
                self.note(LogLevel::Warn, None, || format!("Only paused tasks were left, so the macro ended: {}.", quoted(&names)));
                Ok(())
            }
        }
    }

    /* ---- Basics ---- */

    fn check(&self) -> Result<(), Halt> {
        if self.control.stopped() {
            Err(Halt::Stopped)
        } else {
            Ok(())
        }
    }

    fn breathe(&mut self) -> Result<(), Halt> {
        self.host.breathe();
        if self.paused.load(Ordering::Acquire) {
            // Others may need mouse and keyboard before they can resume this one.
            let (tasks, control, paused) = (&self.common.tasks, &self.control, &self.paused);
            tasks.without_input(self.id, control, || tasks.wait_while_paused(paused, control));
        }
        self.check()
    }

    fn pause_for(&mut self, ms: f64) -> Result<(), Fault> {
        if self.control.stopped() {
            return Err(Fault::Stopped);
        }
        if ms > 0.0 {
            self.host.sleep(millis(ms))?;
        }
        Ok(())
    }

    fn sleep(&mut self, ms: f64) -> Result<(), Halt> {
        self.pause_for(ms).map_err(|fault| match fault {
            Fault::Stopped => Halt::Stopped,
            Fault::Failed(message) => Halt::Failed { node: None, message },
        })
    }

    fn halt(&self, step: &Step, title: &str, fault: Fault) -> Halt {
        match fault {
            Fault::Stopped => Halt::Stopped,
            Fault::Failed(message) => Halt::Failed { node: Some(step.id.clone()), message: format!("{title}: {message}") },
        }
    }

    fn fail(&self, step: &Step, message: String) -> Halt {
        Halt::Failed { node: Some(step.id.clone()), message }
    }

    fn log(&mut self, level: LogLevel, step: &Step, message: impl FnOnce() -> String) {
        self.note(level, Some(&step.id), message);
    }

    fn note(&mut self, level: LogLevel, node: Option<&Arc<str>>, message: impl FnOnce() -> String) {
        if self.host.wants_log() {
            // The log keeps thousands of lines, so none of them may be huge.
            self.host.log(level, node, shorten(mask_webhooks(&message()).into_owned(), MAX_LOG_LINE));
        }
    }

    /* ---- Variables ---- */

    fn eval(&mut self, source: &Source) -> Result<Value, String> {
        let shared = self.common.shared.lock();
        self.eval_with(&shared, source)
    }

    fn eval_with(&mut self, shared: &[Value], source: &Source) -> Result<Value, String> {
        let expr = source.as_ref().map_err(String::clone)?;
        let frame = self.frames.last();
        let locals = frame.map_or(&[][..], |f| &f.locals);
        let info = RunInfo {
            started: self.common.started,
            elapsed_seconds: self.host.now().saturating_sub(self.common.started_after).as_secs_f64(),
            macro_name: &self.program.name,
            script: frame.map_or("", |f| &self.program.scripts[f.script].name),
            repeat: self.repeats,
        };
        expr.eval(&mut Scope { host: self.host, locals, shared, info, tasks: &self.common.tasks })
    }

    fn variable(&self, slot: Slot) -> Option<Value> {
        match slot {
            Slot::Local(i) => self.frames.last()?.locals.get(i).cloned(),
            Slot::Shared(i) => self.common.shared.lock().get(i).cloned(),
            Slot::Tag(_) | Slot::Unknown => None,
        }
    }

    fn assign(&mut self, name: &str, slot: Slot, value: Value) -> Result<Value, String> {
        let common = self.common;
        self.assign_with(&mut common.shared.lock(), name, slot, value)
    }

    fn assign_with(&mut self, shared: &mut [Value], name: &str, slot: Slot, value: Value) -> Result<Value, String> {
        let program = self.program;
        let frame = self.frames.last_mut();
        let (def, target) = match (slot, frame) {
            (Slot::Local(i), Some(f)) => (&program.scripts[f.script].locals[i], &mut f.locals[i]),
            (Slot::Shared(i), _) => (&program.shared[i], &mut shared[i]),
            _ => return Err(format!("Unknown variable \"{name}\".")),
        };
        *target = value.convert(def.kind)?;
        Ok(target.clone())
    }

    fn snapshot(&self) -> Vec<VariableSnapshot> {
        let Some(frame) = self.frames.last() else { return Vec::new() };
        let own = &self.program.scripts[frame.script].locals;
        let list = |defs: &'e [SlotDef], values: &[Value], shared: bool| -> Vec<VariableSnapshot> {
            let short = |v: &Value| match v {
                Value::Image(i) => Value::Text(i.as_ref().map_or("no image".into(), |i| format!("image {}", i.size()).into())),
                Value::Text(t) if t.contains("/webhooks/") => Value::Text(truncate(&mask_webhooks(t), 200).into()),
                Value::Text(t) if t.len() > 200 => Value::Text(t.chars().take(200).collect::<String>().into()),
                v => v.clone(),
            };
            defs.iter().zip(values).map(|(d, v)| VariableSnapshot { name: d.name.clone(), value: short(v), shared }).collect()
        };
        let mut out = list(own, &frame.locals, false);
        out.extend(list(&self.program.shared, &self.common.shared.lock(), true).into_iter().filter(|v| !own.iter().any(|d| d.name == v.name)));
        out
    }

    /// Parameters with the computed ones filled in.
    fn compute(&mut self, step: &Step, computed: &Computed) -> Result<Params, Halt> {
        let mut params = computed.params.clone();
        let mut fill = || {
            for (field, source) in &computed.fields {
                let value = self.eval(source)?;
                params.insert(field.key.into(), actions::to_param(field, &value)?);
            }
            actions::validate(&step.kind, &params).map_or(Ok(()), Err)
        };
        match fill() {
            Ok(()) => Ok(params),
            Err(message) => Err(self.halt(step, step.def.title, message.into())),
        }
    }

    /* ---- Scripts and chains ---- */

    /// Runs a script with fresh local variables. Returns them with the signal.
    fn run_script(&mut self, index: usize, args: Vec<(usize, Value)>, depth: usize) -> Result<(Signal, Vec<Value>), Halt> {
        let code = &self.program.scripts[index];
        let mut locals = initial(&code.locals);
        for (input, value) in args {
            locals[code.inputs[input].slot] = value;
        }
        // The main script never ends for the others, so it cannot keep anything to itself.
        let keep = code.keep_input && index != 0;
        if keep && !self.common.tasks.take_input(self.id, &self.control) {
            return Err(Halt::Stopped);
        }
        self.frames.push(Frame { script: index, locals });
        let signal = self.run_chain(index, code.first, depth);
        if keep {
            self.common.tasks.release_input(self.id);
        }
        let locals = self.frames.pop().map(|f| f.locals).unwrap_or_default();
        Ok((signal?, locals))
    }

    fn run_chain(&mut self, script: usize, start: Option<usize>, depth: usize) -> Result<Signal, Halt> {
        if depth > MAX_DEPTH {
            return Err(Halt::Failed { node: None, message: "Blocks are nested too deeply (more than 256 levels).".into() });
        }
        let program = self.program;
        let mut current = start;
        while let Some(index) = current {
            self.breathe()?;
            let step = &program.scripts[script].steps[index];
            current = step.next;
            if !step.enabled {
                continue;
            }
            self.debug(step, depth)?;
            self.common.steps.fetch_add(1, Ordering::Relaxed);

            self.host.node(&step.id, true);
            let outcome = self.run_step(script, step, depth);
            self.host.node(&step.id, false);
            match outcome? {
                Signal::Normal => {}
                signal => return Ok(signal),
            }
        }
        Ok(Signal::Normal)
    }

    fn debug(&mut self, step: &Step, depth: usize) -> Result<(), Halt> {
        let Some(debugger) = self.common.debugger else { return Ok(()) };
        loop {
            let reason = match debugger.check(self.id, &step.id, depth) {
                Check::Go => return Ok(()),
                Check::Pause(reason) => reason,
                Check::Hold => {
                    debugger.hold(&self.control);
                    self.check()?;
                    continue;
                }
            };
            let info = PauseInfo {
                node_id: step.id.clone(),
                depth,
                step: self.common.steps.load(Ordering::Relaxed) + 1,
                repeat: self.repeats,
                loops: self.loops.clone(),
                calls: self.frames.iter().map(|f| self.program.scripts[f.script].id.clone()).collect(),
                reason,
                task: self.common.tasks.label(self.id),
                variables: self.snapshot(),
            };
            match debugger.pause(info, self.id, &self.control) {
                Paused::Resumed => return self.check(),
                Paused::Stopped => return Err(Halt::Stopped),
                Paused::Taken => self.check()?,
            }
        }
    }

    fn run_step(&mut self, script: usize, step: &'e Step, depth: usize) -> Result<Signal, Halt> {
        match &step.work {
            Work::Action(code) => {
                self.run_action(step, code)?;
                Ok(Signal::Normal)
            }
            Work::If { condition, then, otherwise } => {
                let (yes, detail) = self.test(step, condition)?;
                self.log(LogLevel::Info, step, || format!("If → {} ({detail})", if yes { "Then" } else { "Else" }));
                match if yes { then } else { otherwise } {
                    Some(start) => self.run_chain(script, Some(*start), depth + 1),
                    None => Ok(Signal::Normal),
                }
            }
            Work::Loop { spec, condition, body } => {
                self.loops.push(LoopFrame { node_id: step.id.clone(), iteration: 0, total: None });
                let result = self.run_loop(script, step, spec, condition, *body, depth);
                self.loops.pop();
                result
            }
            Work::Call(call) => self.run_call(step, call, depth),
            Work::Stop => {
                self.log(LogLevel::Info, step, || "End macro requested.".into());
                Ok(Signal::Stop)
            }
            Work::Break => Ok(Signal::Break),
            Work::Continue => Ok(Signal::Continue),
            Work::Return => Ok(Signal::Return),
        }
    }

    fn run_loop(&mut self, script: usize, step: &Step, spec: &LoopCode, condition: &Test, body: Option<usize>, depth: usize) -> Result<Signal, Halt> {
        let spec = match spec {
            LoopCode::Fixed(spec) => *spec,
            LoopCode::Computed(computed) => LoopSpec::read(&self.compute(step, computed)?),
        };
        if body.is_none() {
            self.log(LogLevel::Warn, step, || "Loop body is empty — nothing to repeat.".into());
            return Ok(Signal::Normal);
        }
        if let (LoopMode::Count, Some(frame)) = (spec.mode, self.loops.last_mut()) {
            frame.total = Some(spec.count);
        }
        let mut iteration: u64 = 0;
        loop {
            self.check()?;
            match spec.mode {
                LoopMode::Count if iteration >= spec.count => return Ok(Signal::Normal),
                LoopMode::While => {
                    let (yes, detail) = self.test(step, condition)?;
                    if !yes {
                        let plural = if iteration == 1 { "" } else { "s" };
                        self.log(LogLevel::Info, step, || format!("Loop finished after {iteration} iteration{plural} ({detail})"));
                        return Ok(Signal::Normal);
                    }
                    if spec.max_iterations != 0 && iteration >= spec.max_iterations {
                        let limit = thousands(spec.max_iterations);
                        return Err(self.fail(step, format!("Loop safety limit reached ({limit} iterations) at {detail}.")));
                    }
                }
                _ => {}
            }
            iteration += 1;
            if let Some(frame) = self.loops.last_mut() {
                frame.iteration = iteration;
            }
            match self.run_chain(script, body, depth + 1)? {
                signal @ (Signal::Stop | Signal::Return) => return Ok(signal),
                Signal::Break => return Ok(Signal::Normal),
                Signal::Normal | Signal::Continue => {}
            }
            self.breathe()?;
            if spec.mode != LoopMode::Count || iteration < spec.count {
                self.sleep(spec.interval)?;
            }
        }
    }

    fn run_call(&mut self, step: &'e Step, call: &'e CallCode, depth: usize) -> Result<Signal, Halt> {
        let program = self.program;
        let title = step.def.title;
        let Some(target) = call.target else {
            return Err(self.fail(step, format!("{title}: the script this step calls no longer exists.")));
        };
        let code = &program.scripts[target];
        // A task begins anew, so it cannot recurse.
        if call.task.is_none() && self.frames.iter().any(|f| f.script == target) {
            let mut path: Vec<&str> = self.frames.iter().map(|f| program.scripts[f.script].name.as_str()).collect();
            path.push(&code.name);
            return Err(self.fail(step, format!("Recursive call stopped: {}.", path.join(" → "))));
        }

        let mut args = Vec::with_capacity(call.args.len());
        for (input, source) in &call.args {
            let kind = code.locals[code.inputs[*input].slot].kind;
            let value = self.eval(source).and_then(|v| v.convert(kind));
            args.push((*input, value.map_err(|e| self.halt(step, &code.name, e.into()))?));
        }
        if let Some(task) = &call.task {
            return self.start_task(step, call, task, target, args);
        }
        self.log(LogLevel::Action, step, || {
            let given = code.inputs.iter().enumerate().map(|(i, input)| {
                let value = args.iter().find(|(n, _)| *n == i).map_or(&code.locals[input.slot].initial, |(_, v)| v);
                format!("{} = {}", input.name, value.literal())
            });
            truncate(&format!("{title} {}({})", code.name, given.collect::<Vec<_>>().join(", ")), 300)
        });

        let (signal, locals) = self.run_script(target, args, depth + 1)?;
        if signal == Signal::Stop {
            return Ok(Signal::Stop);
        }
        self.take_results(step, call, target, &locals)?;
        Ok(Signal::Normal)
    }

    /// Stores the outputs of a script in the variables that the call names.
    fn take_results(&mut self, step: &Step, call: &CallCode, target: usize, locals: &[Value]) -> Result<(), Halt> {
        let code = &self.program.scripts[target];
        for (output, name, slot) in &call.results {
            let value = locals[code.outputs[*output].slot].clone();
            self.assign(name, *slot, value).map_err(|e| self.halt(step, &code.name, e.into()))?;
        }
        if !code.outputs.is_empty() {
            self.log(LogLevel::Info, step, || {
                let values = code.outputs.iter().map(|o| format!("{} = {}", o.name, locals[o.slot].literal()));
                truncate(&format!("{} returned {}", code.name, values.collect::<Vec<_>>().join(", ")), 300)
            });
        }
        Ok(())
    }

    /* ---- Tasks ---- */

    fn start_task(&mut self, step: &'e Step, call: &'e CallCode, task: &'e TaskCode, target: usize, args: Vec<(usize, Value)>) -> Result<Signal, Halt> {
        let tasks = &self.common.tasks;
        let ticket = match tasks.begin(&task.name, task.again, task.until_main, &self.control) {
            Begin::Started(ticket) => ticket,
            Begin::Stopped => return Err(Halt::Stopped),
            Begin::Running => {
                self.log(LogLevel::Info, step, || format!("The task \"{}\" is already running.", task.name));
                return Ok(Signal::Normal);
            }
            Begin::Full => {
                let message = format!("{MAX_TASKS} tasks are already running, so \"{}\" cannot start.", task.name);
                return Err(self.fail(step, message));
            }
        };
        let id = ticket.id;
        let Some(make) = self.host.for_task(id, &ticket.label, &ticket.control) else {
            tasks.finish(id);
            return Err(self.fail(step, "Tasks are not available here.".into()));
        };
        let label = ticket.label.clone();
        self.log(LogLevel::Action, step, || format!("Started the task \"{label}\""));
        let job = Job { common: self.common, scope: self.scope, ticket, step, call, task, target, args, repeats: self.repeats };
        let spawned = thread::Builder::new().name("task".into()).stack_size(STACK_SIZE).spawn_scoped(self.scope, move || job.run(make));
        if let Err(e) = spawned {
            self.common.tasks.finish(id);
            return Err(self.fail(step, format!("The task \"{}\" could not be started: {e}", task.name)));
        }
        Ok(Signal::Normal)
    }

    /// Runs a task from its first to its last step. Returns whether it ends the whole macro.
    fn run_task(&mut self, step: &Step, call: &CallCode, task: &TaskCode, target: usize, args: Vec<(usize, Value)>, label: &str) -> Option<End> {
        let result = match self.run_script(target, args, 0) {
            Ok((Signal::Stop, _)) => return Some(End::Done),
            Ok((_, locals)) => self.take_results(step, call, target, &locals),
            Err(halt) => Err(halt),
        };
        match result {
            Ok(()) => {
                self.note(LogLevel::Info, Some(&step.id), || format!("The task \"{label}\" is done."));
                None
            }
            Err(_) if self.control.stopped() => {
                self.note(LogLevel::Info, Some(&step.id), || format!("The task \"{label}\" was stopped."));
                None
            }
            Err(Halt::Stopped) => None,
            Err(Halt::Failed { node, message }) if task.alone => {
                self.note(LogLevel::Error, node.as_ref(), || format!("The task \"{label}\" failed: {message} The macro goes on."));
                None
            }
            Err(Halt::Failed { node, message }) => Some(End::Failed { node, message: format!("Task \"{label}\": {message}") }),
        }
    }

    fn request(&mut self, step: &Step, name: Option<&str>, request: TaskRequest) -> Result<(), Fault> {
        let (tasks, control, id) = (&self.common.tasks, &self.control, self.id);
        let shown = || name.map_or("the tasks".to_owned(), |n| format!("the task \"{n}\""));
        let changed = match request {
            TaskRequest::Stop => tasks.stop(name, id, control),
            TaskRequest::Pause(paused) => tasks.pause(name, id, paused),
            TaskRequest::Wait(limit) => {
                let (host, started) = (&self.host, self.host.now());
                let left = || limit.map(|ms| millis(ms).saturating_sub(host.now().saturating_sub(started)));
                let mut result = Waited::Stopped;
                // The tasks may need mouse and keyboard to get done.
                tasks.without_input(id, control, || result = tasks.wait(name, id, control, left));
                return match result {
                    Waited::Done => Ok(()),
                    Waited::Stopped => Err(Fault::Stopped),
                    Waited::TimedOut => Err(format!("Waiting for {} took longer than {}.", shown(), format_ms(limit.unwrap_or_default())).into()),
                    Waited::Stuck => Err(format!("Waiting for {} would never end, because everything that still runs is waiting or paused.", shown()).into()),
                };
            }
        };
        if changed == 0 && name.is_some() {
            let what = match request {
                TaskRequest::Pause(true) => "is not running or is already paused",
                TaskRequest::Pause(false) => "is not paused",
                _ => "is not running",
            };
            self.log(LogLevel::Info, step, || format!("The task \"{}\" {what}.", name.unwrap_or_default()));
        }
        Ok(())
    }

    /* ---- Actions ---- */

    fn run_action(&mut self, step: &Step, code: &ActionCode) -> Result<(), Halt> {
        let result = self.try_action(step, code);
        let Some(recover) = &step.on_error else { return result };
        let problem = match result {
            Ok(()) => String::new(),
            Err(Halt::Failed { message, .. }) if !self.control.stopped() => {
                self.log(LogLevel::Warn, step, || format!("{message} The macro goes on."));
                message
            }
            Err(halt) => return Err(halt),
        };
        if let Some((name, slot)) = &recover.store {
            self.store(name, *slot, Value::Text(problem.into())).map_err(|e| self.halt(step, step.def.title, e.into()))?;
        }
        Ok(())
    }

    fn try_action(&mut self, step: &Step, code: &ActionCode) -> Result<(), Halt> {
        let fresh;
        let prepared = match code {
            ActionCode::Fixed(prepared) => prepared,
            ActionCode::Computed(computed) => {
                let params = self.compute(step, computed)?;
                fresh = self.prepare(step, &params);
                &fresh
            }
        };
        let run = match &prepared.run {
            // Reported without a title: the step has no usable definition.
            Err(message) if actions::find(&step.kind).is_none() => return Err(self.fail(step, message.clone())),
            run => run,
        };
        self.log(LogLevel::Action, step, || prepared.summary.clone());
        let result = match run {
            Err(message) => Err(message.clone().into()),
            Ok(Run::Op(op)) => self.perform(step, op),
            Ok(Run::Module { call, images, outputs }) => self.module(step, call, images, outputs),
            Ok(Run::Set { name, slot, value }) => self.set(step, name, *slot, value).map_err(Fault::from),
        };
        result.map_err(|fault| self.halt(step, step.def.title, fault))
    }

    fn prepare(&self, step: &Step, params: &Params) -> Prepared {
        let locals = self.frames.last().map_or(&[][..], |f| &self.program.scripts[f.script].locals);
        self.program.scope(locals).prepare(&step.kind, params)
    }

    fn set(&mut self, step: &Step, name: &str, slot: Slot, source: &Source) -> Result<(), String> {
        // Other tasks must not change the variable in between.
        let common = self.common;
        let mut shared = common.shared.lock();
        let value = self.eval_with(&shared, source)?;
        let stored = self.assign_with(&mut shared, name, slot, value)?;
        drop(shared);
        self.log(LogLevel::Info, step, || format!("{name} is now {}", stored.to_json_text()));
        Ok(())
    }

    /// Stores a result of a module. Problems name the variable, but do not repeat a long value.
    fn store(&mut self, name: &str, slot: Slot, value: Value) -> Result<(), String> {
        self.assign(name, slot, value).map(drop).map_err(|e| format!("The variable \"{name}\" cannot hold the result: {}", shorten(e, 200)))
    }

    fn module(&mut self, step: &Step, call: &Call, images: &[(Arc<str>, Slot)], outputs: &[(&'static str, Arc<str>, Slot)]) -> Result<(), Fault> {
        let images = images.iter().map(|(name, slot)| match self.variable(*slot) {
            Some(Value::Image(Some(image))) => Ok(image),
            Some(Value::Image(None)) => Err(format!("The variable \"{name}\" contains no image yet.")),
            _ => Err(format!("The variable \"{name}\" is not an image variable.")),
        });
        let images = images.collect::<Result<Vec<_>, _>>()?;
        let reply = self.host.module(&step.id, call, &images)?;
        if !reply.message.is_empty() {
            self.log(LogLevel::Info, step, || reply.message);
        }
        for (key, value) in reply.values {
            if let Some((_, name, slot)) = outputs.iter().find(|(k, ..)| *k == key) {
                self.store(name, *slot, value)?;
            }
        }
        reply.failure.map_or(Ok(()), |message| Err(message.into()))
    }

    /// Mouse and keyboard are for one task at a time, for as long as the step takes.
    fn perform(&mut self, step: &Step, op: &Op) -> Result<(), Fault> {
        if !op.uses_input() {
            return self.carry_out(step, op);
        }
        if !self.common.tasks.take_input(self.id, &self.control) {
            return Err(Fault::Stopped);
        }
        let result = self.carry_out(step, op);
        self.common.tasks.release_input(self.id);
        result
    }

    fn carry_out(&mut self, step: &Step, op: &Op) -> Result<(), Fault> {
        match op {
            Op::Task(name, request) => self.request(step, name.as_deref(), *request)?,
            Op::Nothing | Op::SetVariable { .. } | Op::Module(_) => {}
            Op::Log(level, message) => self.log(*level, step, || message.clone()),
            Op::Move { x, y, duration, smooth } => self.travel(*x, *y, *duration, *smooth)?,
            Op::MoveBy { dx, dy, duration, smooth } => {
                let (x, y) = self.host.cursor()?;
                self.travel(f64::from(x) + dx, f64::from(y) + dy, *duration, *smooth)?;
            }
            Op::Click { button, count, hold, interval, at } => {
                if let Some((x, y)) = at {
                    self.host.mouse_move(*x as i32, *y as i32)?;
                }
                for i in 1..=*count {
                    self.host.mouse_button(*button, true)?;
                    let held = if *hold > 0.0 { self.pause_for(*hold) } else { Ok(()) };
                    self.host.mouse_button(*button, false)?;
                    held?;
                    if i < *count && *interval > 0.0 {
                        self.pause_for(*interval)?;
                    }
                }
            }
            Op::Button(button, down) => self.host.mouse_button(*button, *down)?,
            Op::Scroll { up, amount, interval } => {
                for i in 1..=*amount {
                    self.host.wheel(if *up { 120 } else { -120 })?;
                    if i < *amount && *interval > 0.0 {
                        self.pause_for(*interval)?;
                    }
                }
            }
            Op::Drag { from, to, button, duration } => {
                self.host.mouse_move(from.0 as i32, from.1 as i32)?;
                self.host.mouse_button(*button, true)?;
                let moved = self.travel(to.0, to.1, *duration, true);
                self.host.mouse_button(*button, false)?;
                moved?;
            }
            Op::Press { keys, hold } => {
                let mut held = Ok(());
                let mut pressed = 0;
                for key in keys {
                    held = self.host.key(*key, true);
                    if held.is_err() {
                        break;
                    }
                    pressed += 1;
                }
                if held.is_ok() && *hold > 0.0 {
                    held = self.pause_for(*hold);
                }
                // Whatever happened, do not leave keys down.
                for key in keys[..pressed].iter().rev() {
                    let released = self.host.key(*key, false);
                    held = held.and(released);
                }
                held?;
            }
            Op::Keys(keys, down) => {
                for key in keys {
                    self.host.key(*key, *down)?;
                }
            }
            Op::Type { text, interval } => self.host.type_text(text, millis(*interval))?,
            Op::Wait { ms, jitter } => {
                let offset = if *jitter > 0.0 { (self.host.random() * 2.0 - 1.0) * jitter } else { 0.0 };
                self.pause_for(js_round(ms + offset))?;
            }
            Op::Open(target) => self.host.open(target)?,
            Op::CopyText(text) => self.host.copy_text(text)?,
            Op::CopyAsset(id) => {
                let program = self.program;
                let asset = program.assets.iter().find(|a| a.id == *id).ok_or("The asset no longer exists.")?;
                if asset.mime.starts_with("image/") {
                    self.host.copy_image(asset)?;
                } else {
                    use base64::Engine as _;
                    let bytes = base64::engine::general_purpose::STANDARD.decode(&asset.data).map_err(|e| e.to_string())?;
                    let text = String::from_utf8_lossy(&bytes);
                    self.host.copy_text(text.strip_prefix('\u{feff}').unwrap_or(&text))?;
                }
            }
        }
        Ok(())
    }

    /// Animates the cursor to (x, y).
    fn travel(&mut self, x: f64, y: f64, duration: f64, smooth: bool) -> Result<(), Fault> {
        let (x, y) = (js_round(x), js_round(y));
        if duration <= 0.0 {
            return self.host.mouse_move(x as i32, y as i32);
        }
        let (cx, cy) = self.host.cursor()?;
        let (from_x, from_y) = (f64::from(cx), f64::from(cy));
        if (from_x, from_y) == (x, y) {
            return self.pause_for(duration);
        }
        let started = self.host.now();
        let frames = js_round(duration / 15.0).clamp(1.0, 4000.0) as u32;
        for i in 1..=frames {
            let t = f64::from(i) / f64::from(frames);
            // Aim for absolute times, so late wake-ups do not add up.
            let late = self.host.now().saturating_sub(started);
            let wait = millis(duration * t).saturating_sub(late);
            self.pause_for(wait.as_secs_f64() * 1000.0)?;
            let e = if smooth { t * t * (3.0 - 2.0 * t) } else { t };
            self.host.mouse_move(js_round(from_x + (x - from_x) * e) as i32, js_round(from_y + (y - from_y) * e) as i32)?;
        }
        Ok(())
    }

    fn test<'t>(&mut self, step: &Step, test: &'t Test) -> Result<(bool, Detail<'t>), Halt> {
        match test {
            Test::Expr { source, expr } => match self.eval(expr) {
                Ok(v) => Ok((v.truthy(), Detail::Expr(source, v.truthy()))),
                Err(e) => Err(self.halt(step, "Condition", e.into())),
            },
            Test::Chance(chance) => {
                let roll = self.host.random() * 100.0;
                Ok((roll < *chance, Detail::Chance(roll, *chance)))
            }
            Test::Pixel { x, y, color, want, tolerance } => {
                let got = match self.host.pixel(*x, *y) {
                    Ok(rgb) => rgb,
                    Err(fault) => return Err(self.halt(step, &format!("Could not read pixel ({x}, {y})"), fault)),
                };
                let limit = crate::condition::channel_limit(*tolerance);
                let ok = got.iter().zip(want).all(|(a, b)| a.abs_diff(*b) <= limit);
                Ok((ok, Detail::Pixel { x: *x, y: *y, got, color, tolerance: *tolerance, ok }))
            }
        }
    }
}

/// Everything the thread of a task needs.
struct Job<'s, 'e: 's> {
    common: &'e Common<'e>,
    scope: &'s thread::Scope<'s, 'e>,
    ticket: Ticket,
    /// The call that started it.
    step: &'e Step,
    call: &'e CallCode,
    task: &'e TaskCode,
    target: usize,
    args: Vec<(usize, Value)>,
    repeats: u64,
}

impl<'s, 'e: 's> Job<'s, 'e> {
    fn run<H: Host + 'static>(self, make: MakeHost<H>) {
        let Job { common, scope, ticket, step, call, task, target, args, repeats } = self;
        let Ticket { id, label, control, paused, after } = ticket;
        // A bug in one task must not leave the others running forever.
        let result = catch_unwind(AssertUnwindSafe(|| {
            // Restarted: the earlier one still has to let go of its keys.
            if !common.tasks.wait_gone(&after, &control) {
                return None;
            }
            let mut host = make();
            let mut runner = Runner { common, program: common.program, scope, host: &mut host, id, control, paused, frames: Vec::new(), loops: Vec::new(), repeats };
            runner.run_task(step, call, task, target, args, &label)
        }));
        let end = result.unwrap_or_else(|panic| {
            let text = panic.downcast_ref::<String>().map(String::as_str).or_else(|| panic.downcast_ref::<&str>().copied());
            Some(End::Failed { node: None, message: format!("Task \"{label}\": Internal error: {}", text.unwrap_or("unknown")) })
        });
        // The reason comes first: without tasks, the main script takes the run for finished.
        if let Some(end) = end {
            common.tasks.end(end);
        }
        // Before anyone who waits for this task goes on, or stepping would miss them.
        if let Some(debugger) = common.debugger {
            debugger.task_ended(id);
        }
        common.tasks.finish(id);
    }
}

/// Explains the outcome of a condition; only formatted when logged.
enum Detail<'t> {
    Expr(&'t str, bool),
    Chance(f64, f64),
    Pixel { x: i32, y: i32, got: [u8; 3], color: &'t str, tolerance: f64, ok: bool },
}

impl fmt::Display for Detail<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Detail::Expr(source, value) => write!(f, "{} is {value}", truncate(source, 80)),
            Detail::Chance(roll, chance) => write!(f, "random {roll:.1}% vs {}%", js_number(*chance)),
            Detail::Pixel { x, y, got: [r, g, b], color, tolerance, ok } => {
                let verdict = if *ok { "match" } else { "no match" };
                write!(f, "pixel ({x}, {y}) is #{r:02x}{g:02x}{b:02x}, wanted {color} ±{}% → {verdict}", js_number(*tolerance))
            }
        }
    }
}
