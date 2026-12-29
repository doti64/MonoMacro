//! Executes a compiled macro against a [`Host`].
//!
//! Memory use is constant while a macro runs: nothing accumulates per step,
//! repeat or loop iteration, and counters are 64 bit. Runs have no built-in
//! limit on steps or time.

use crate::actions::{self, Button, LogLevel, Op};
use crate::control::Control;
use crate::debugger::{Debugger, LoopFrame, PauseInfo, VariableSnapshot};
use crate::expr::{Env, Slot, Value};
use crate::keys::Key;
use crate::model::{Asset, RunStatus};
use crate::modules::{Call, Reply};
use crate::picture::Picture;
use crate::program::{ActionCode, CallCode, Computed, LoopCode, LoopMode, LoopSpec, Prepared, Program, Run, SlotDef, Source, Step, Test, Work};
use crate::util::{mask_webhooks, js_number, js_round, thousands, truncate, Params};
use serde::Serialize;
use std::fmt;
use std::sync::Arc;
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

/// Everything a macro can do to, or learn from, the outside world.
pub trait Host {
    /// Run time so far, without the time spent paused.
    fn now(&self) -> Duration;
    /// Waits. Returns `Fault::Stopped` as soon as the run is stopped.
    fn sleep(&mut self, time: Duration) -> Result<(), Fault>;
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
    fn log(&mut self, level: LogLevel, node: &Arc<str>, message: String);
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

pub struct Engine<'a, H: Host> {
    program: &'a Program,
    host: &'a mut H,
    control: &'a Control,
    debugger: Option<&'a Debugger>,
    shared: Vec<Value>,
    /// Scripts being executed, main script first.
    frames: Vec<Frame>,
    /// Loops being executed, outermost first.
    loops: Vec<LoopFrame>,
    steps: u64,
    repeats: u64,
}

struct Scope<'e, H: Host> {
    host: &'e mut H,
    locals: &'e [Value],
    shared: &'e [Value],
}

impl<H: Host> Env for Scope<'_, H> {
    fn get(&self, slot: Slot) -> Option<Value> {
        match slot {
            Slot::Local(i) => self.locals.get(i).cloned(),
            Slot::Shared(i) => self.shared.get(i).cloned(),
            Slot::Unknown => None,
        }
    }
    fn random(&mut self) -> f64 {
        self.host.random()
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

impl<'a, H: Host> Engine<'a, H> {
    pub fn new(program: &'a Program, host: &'a mut H, control: &'a Control, debugger: Option<&'a Debugger>) -> Self {
        Engine { program, host, control, debugger, shared: initial(&program.shared), frames: Vec::new(), loops: Vec::new(), steps: 0, repeats: 0 }
    }

    pub fn run(mut self) -> RunResult {
        let started = self.host.now();
        let (status, error, failed_node_id) = match self.run_all() {
            Ok(()) => (RunStatus::Success, None, None),
            Err(_) if self.control.stopped() => (RunStatus::Stopped, None, None),
            Err(Halt::Stopped) => (RunStatus::Stopped, None, None),
            Err(Halt::Failed { node, message }) => (RunStatus::Error, Some(mask_webhooks(&message).into_owned()), node),
        };
        let duration_ms = js_round(self.host.now().saturating_sub(started).as_secs_f64() * 1000.0);
        RunResult { status, error, failed_node_id, duration_ms, steps: self.steps, repeats: self.repeats }
    }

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
                return Ok(());
            }
            self.sleep(self.program.repeat_delay)?;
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
        if self.host.wants_log() {
            // The log keeps thousands of lines, so none of them may be huge.
            self.host.log(level, &step.id, shorten(mask_webhooks(&message()).into_owned(), MAX_LOG_LINE));
        }
    }

    /* ---- Variables ---- */

    fn eval(&mut self, source: &Source) -> Result<Value, String> {
        let expr = source.as_ref().map_err(String::clone)?;
        let locals = self.frames.last().map_or(&[][..], |f| &f.locals);
        expr.eval(&mut Scope { host: self.host, locals, shared: &self.shared })
    }

    fn variable(&self, slot: Slot) -> Option<&Value> {
        match slot {
            Slot::Local(i) => self.frames.last()?.locals.get(i),
            Slot::Shared(i) => self.shared.get(i),
            Slot::Unknown => None,
        }
    }

    fn assign(&mut self, name: &str, slot: Slot, value: Value) -> Result<Value, String> {
        let program = self.program;
        let frame = self.frames.last_mut();
        let (def, target) = match (slot, frame) {
            (Slot::Local(i), Some(f)) => (&program.scripts[f.script].locals[i], &mut f.locals[i]),
            (Slot::Shared(i), _) => (&program.shared[i], &mut self.shared[i]),
            _ => return Err(format!("Unknown variable \"{name}\".")),
        };
        *target = value.convert(def.kind)?;
        Ok(target.clone())
    }

    fn snapshot(&self) -> Vec<VariableSnapshot> {
        let Some(frame) = self.frames.last() else { return Vec::new() };
        let own = &self.program.scripts[frame.script].locals;
        let list = |defs: &'a [SlotDef], values: &[Value], shared: bool| -> Vec<VariableSnapshot> {
            let short = |v: &Value| match v {
                Value::Image(i) => Value::Text(i.as_ref().map_or("no image".into(), |i| format!("image {}", i.size()).into())),
                Value::Text(t) if t.contains("/webhooks/") => Value::Text(truncate(&mask_webhooks(t), 200).into()),
                Value::Text(t) if t.len() > 200 => Value::Text(t.chars().take(200).collect::<String>().into()),
                v => v.clone(),
            };
            defs.iter().zip(values).map(|(d, v)| VariableSnapshot { name: d.name.clone(), value: short(v), shared }).collect()
        };
        let mut out = list(own, &frame.locals, false);
        out.extend(list(&self.program.shared, &self.shared, true).into_iter().filter(|v| !own.iter().any(|d| d.name == v.name)));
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
        self.frames.push(Frame { script: index, locals });
        let signal = self.run_chain(index, code.first, depth);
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
            self.steps += 1;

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
        let Some(debugger) = self.debugger else { return Ok(()) };
        let Some(reason) = debugger.check(&step.id, depth) else { return Ok(()) };
        let info = PauseInfo {
            node_id: step.id.clone(),
            depth,
            step: self.steps + 1,
            repeat: self.repeats,
            loops: self.loops.clone(),
            calls: self.frames.iter().map(|f| self.program.scripts[f.script].id.clone()).collect(),
            reason,
            variables: self.snapshot(),
        };
        if debugger.pause(info) {
            self.check()
        } else {
            Err(Halt::Stopped)
        }
    }

    fn run_step(&mut self, script: usize, step: &Step, depth: usize) -> Result<Signal, Halt> {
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

    fn run_call(&mut self, step: &Step, call: &CallCode, depth: usize) -> Result<Signal, Halt> {
        let program = self.program;
        let title = step.def.title;
        let Some(target) = call.target else {
            return Err(self.fail(step, format!("{title}: the script this step calls no longer exists.")));
        };
        let code = &program.scripts[target];
        if self.frames.iter().any(|f| f.script == target) {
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
        Ok(Signal::Normal)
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
        let value = self.eval(source)?;
        let stored = self.assign(name, slot, value)?;
        self.log(LogLevel::Info, step, || format!("{name} is now {}", stored.to_json_text()));
        Ok(())
    }

    /// Stores a result of a module. Problems name the variable, but do not repeat a long value.
    fn store(&mut self, name: &str, slot: Slot, value: Value) -> Result<(), String> {
        self.assign(name, slot, value).map(drop).map_err(|e| format!("The variable \"{name}\" cannot hold the result: {}", shorten(e, 200)))
    }

    fn module(&mut self, step: &Step, call: &Call, images: &[(Arc<str>, Slot)], outputs: &[(&'static str, Arc<str>, Slot)]) -> Result<(), Fault> {
        let images = images.iter().map(|(name, slot)| match self.variable(*slot) {
            Some(Value::Image(Some(image))) => Ok(image.clone()),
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

    fn perform(&mut self, step: &Step, op: &Op) -> Result<(), Fault> {
        match op {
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
                let limit = js_round(tolerance / 100.0 * 255.0) as i32;
                let ok = got.iter().zip(want).all(|(a, b)| (i32::from(*a) - i32::from(*b)).abs() <= limit);
                Ok((ok, Detail::Pixel { x: *x, y: *y, got, color, tolerance: *tolerance, ok }))
            }
        }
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
