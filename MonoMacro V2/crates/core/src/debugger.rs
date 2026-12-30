//! Step debugger. The engine asks it before every enabled step; it holds the
//! run at breakpoints, on request and while stepping.

use crate::control::Control;
use crate::expr::Value;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PauseReason {
    Start,
    Breakpoint,
    Step,
    Pause,
    RunTo,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Resume {
    Continue,
    /// Run one instruction, entering branches and loop bodies.
    Step,
    /// Run the current step including everything nested inside it.
    StepOver,
    /// Continue until the given step is about to run.
    RunTo { node_id: String },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopFrame {
    pub node_id: Arc<str>,
    pub iteration: u64,
    /// `None` for while / infinite loops.
    pub total: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct VariableSnapshot {
    pub name: Arc<str>,
    pub value: Value,
    pub shared: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseInfo {
    pub node_id: Arc<str>,
    /// Nesting depth of the step (0 = main timeline).
    pub depth: usize,
    /// 1-based number of the instruction that is about to run.
    pub step: u64,
    /// 1-based whole-macro repeat.
    pub repeat: u64,
    /// Enclosing loops, outermost first.
    pub loops: Vec<LoopFrame>,
    /// Ids of the scripts being executed, main script first.
    pub calls: Vec<Arc<str>>,
    pub reason: PauseReason,
    /// Name of the task that the step belongs to, if it is not the main script.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<Arc<str>>,
    pub variables: Vec<VariableSnapshot>,
}

/// What a step has to do before it runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Check {
    Go,
    Pause(PauseReason),
    /// Another task is paused, which holds all of them.
    Hold,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Paused {
    Resumed,
    Stopped,
    /// Another task paused at the same moment.
    Taken,
}

type PauseHook = Box<dyn Fn(&PauseInfo) + Send + Sync>;
type ResumeHook = Box<dyn Fn() + Send + Sync>;

struct State {
    breakpoints: HashSet<String>,
    command: Resume,
    over_depth: usize,
    /// The task that a step command belongs to.
    task: u64,
    start_pending: bool,
    pause_requested: bool,
    current: Option<(PauseInfo, Instant)>,
    released: bool,
    paused_total: Duration,
}

pub struct Debugger {
    control: Arc<Control>,
    state: Mutex<State>,
    /// False while no step can possibly pause, so plain runs skip the lock.
    armed: AtomicBool,
    on_pause: PauseHook,
    on_resume: ResumeHook,
}

impl Debugger {
    pub fn new(control: Arc<Control>, breakpoints: Vec<String>, pause_at_start: bool, on_pause: PauseHook, on_resume: ResumeHook) -> Self {
        let state = State {
            breakpoints: breakpoints.into_iter().collect(),
            command: Resume::Continue,
            over_depth: 0,
            task: 0,
            start_pending: pause_at_start,
            pause_requested: false,
            current: None,
            released: false,
            paused_total: Duration::ZERO,
        };
        let debugger = Debugger { control, armed: AtomicBool::new(false), state: Mutex::new(state), on_pause, on_resume };
        debugger.arm(&debugger.state.lock());
        debugger
    }

    fn arm(&self, s: &State) {
        let armed = !s.breakpoints.is_empty() || s.start_pending || s.pause_requested || s.command != Resume::Continue || s.current.is_some();
        self.armed.store(armed, Ordering::Release);
    }

    pub fn paused(&self) -> Option<PauseInfo> {
        self.state.lock().current.as_ref().map(|(info, _)| info.clone())
    }

    pub fn is_paused(&self) -> bool {
        self.state.lock().current.is_some()
    }

    /// True while a step / step-over command is being carried out.
    pub fn stepping(&self) -> bool {
        let s = self.state.lock();
        s.current.is_none() && matches!(s.command, Resume::Step | Resume::StepOver)
    }

    /// Total time spent paused, including a pause still in progress.
    pub fn paused_time(&self) -> Duration {
        let s = self.state.lock();
        s.paused_total + s.current.as_ref().map_or(Duration::ZERO, |(_, since)| since.elapsed())
    }

    pub fn set_breakpoints(&self, ids: Vec<String>) {
        let mut s = self.state.lock();
        s.breakpoints = ids.into_iter().collect();
        self.arm(&s);
    }

    /// Pauses before the next step.
    pub fn request_pause(&self) {
        let mut s = self.state.lock();
        if s.current.is_none() {
            s.pause_requested = true;
            self.arm(&s);
        }
    }

    /// Resumes a paused run. False when it is not paused.
    pub fn resume(&self, command: Resume) -> bool {
        {
            let mut s = self.state.lock();
            let Some((info, _)) = &s.current else { return false };
            if s.released {
                return false;
            }
            s.over_depth = info.depth;
            s.command = command;
            s.released = true;
            self.arm(&s);
        }
        self.control.notify();
        true
    }

    /// Whether a task has to pause before this step.
    pub fn check(&self, task: u64, node_id: &str, depth: usize) -> Check {
        if !self.armed.load(Ordering::Acquire) {
            return Check::Go;
        }
        let s = self.state.lock();
        if s.current.is_some() {
            return Check::Hold;
        }
        if s.breakpoints.contains(node_id) {
            return Check::Pause(PauseReason::Breakpoint);
        }
        if s.start_pending {
            return Check::Pause(PauseReason::Start);
        }
        match &s.command {
            Resume::RunTo { node_id: id } if id == node_id => Check::Pause(PauseReason::RunTo),
            _ if s.pause_requested => Check::Pause(PauseReason::Pause),
            Resume::Step if s.task == task => Check::Pause(PauseReason::Step),
            Resume::StepOver if s.task == task && depth <= s.over_depth => Check::Pause(PauseReason::Step),
            _ => Check::Go,
        }
    }

    /// Waits while another task is paused. `own` is the stop signal of the task that asks.
    pub fn hold(&self, own: &Control) {
        self.control.wait_until(|| own.stopped() || self.state.lock().current.is_none());
    }

    /// The task ran its last step. Stepping goes on with whichever task is next.
    pub fn task_ended(&self, task: u64) {
        let mut s = self.state.lock();
        if s.task == task && s.current.is_none() && matches!(s.command, Resume::Step | Resume::StepOver) {
            s.command = Resume::Continue;
            s.pause_requested = true;
            self.arm(&s);
        }
    }

    /// Holds the run until it is resumed. `own` is the stop signal of the task.
    pub fn pause(&self, info: PauseInfo, task: u64, own: &Control) -> Paused {
        {
            let mut s = self.state.lock();
            if s.current.is_some() {
                return Paused::Taken;
            }
            s.start_pending = false;
            s.pause_requested = false;
            s.command = Resume::Continue;
            s.task = task;
            s.released = false;
            s.current = Some((info.clone(), Instant::now()));
            self.arm(&s);
        }
        (self.on_pause)(&info);
        let resumed = self.control.wait_until(|| own.stopped() || self.state.lock().released);
        {
            let mut s = self.state.lock();
            if let Some((_, since)) = s.current.take() {
                s.paused_total += since.elapsed();
            }
            s.released = false;
            self.arm(&s);
        }
        if resumed {
            (self.on_resume)();
        }
        // Lets the other tasks go on.
        self.control.notify();
        if resumed && !own.stopped() { Paused::Resumed } else { Paused::Stopped }
    }
}
