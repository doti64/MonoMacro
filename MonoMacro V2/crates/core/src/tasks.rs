//! Tasks: scripts and custom operations that run at the same time as the rest
//! of the macro, each on a thread of its own.
//!
//! [`Tasks`] knows which ones exist, passes on stop and pause requests, and
//! decides whose turn it is to use the mouse and the keyboard. It keeps nothing
//! about tasks that have ended, so a macro may start any number over time.

use crate::control::Control;
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Tasks that can run at the same time.
pub const MAX_TASKS: usize = 32;
/// Id of the main script, which is not a task itself.
pub const MAIN: u64 = 0;

/// What to do when a task is started that is running already.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Again {
    Leave,
    Restart,
    Another,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TaskInfo {
    pub id: u64,
    pub name: Arc<str>,
    pub paused: bool,
}

/// How a task ends the whole run.
#[derive(Clone, Debug, PartialEq)]
pub enum End {
    /// By an "End macro" step.
    Done,
    Failed { node: Option<Arc<str>>, message: String },
}

/// A new task, before its thread runs.
pub struct Ticket {
    pub id: u64,
    /// Name that is unique among the running tasks.
    pub label: Arc<str>,
    pub control: Arc<Control>,
    pub paused: Arc<AtomicBool>,
    /// Earlier tasks that have to be gone before this one begins.
    pub after: Vec<u64>,
}

pub enum Begin {
    Started(Ticket),
    /// One with this name is running and was left alone.
    Running,
    /// There are too many tasks.
    Full,
    Stopped,
}

#[derive(Debug, PartialEq)]
pub enum Waited {
    Done,
    TimedOut,
    /// Everything that is left waits or is paused.
    Stuck,
    Stopped,
}

#[derive(Debug, PartialEq)]
pub enum Rest {
    Done,
    /// Only paused tasks were left, so nothing could resume them.
    Paused(Vec<Arc<str>>),
    Stopped,
}

struct Task {
    id: u64,
    name: Arc<str>,
    label: Arc<str>,
    control: Arc<Control>,
    paused: Arc<AtomicBool>,
    /// Ends when the main script does.
    until_main: bool,
    /// Tasks it waits for without a time limit.
    waits: Option<Vec<u64>>,
}

impl Task {
    /// False when it was stopped and only has to clean up.
    fn active(&self) -> bool {
        !self.control.stopped()
    }
}

#[derive(Default)]
struct State {
    tasks: Vec<Task>,
    last: u64,
    /// No more tasks can start.
    closed: bool,
    main_waits: Option<Vec<u64>>,
    /// Who uses mouse and keyboard, and how many nested claims it has.
    holder: Option<(u64, usize)>,
    queue: VecDeque<u64>,
    end: Option<End>,
}

fn same(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

impl State {
    fn alive(&self, id: u64) -> bool {
        self.tasks.iter().any(|t| t.id == id)
    }

    /// Tasks with this name, or all except for the one that asks.
    fn pick(&self, name: Option<&str>, me: u64) -> Vec<u64> {
        self.tasks.iter().filter(|t| name.map_or(t.id != me, |n| same(&t.name, n))).map(|t| t.id).collect()
    }

    fn set_waits(&mut self, me: u64, waits: Option<Vec<u64>>) {
        if me == MAIN {
            self.main_waits = waits;
        } else if let Some(t) = self.tasks.iter_mut().find(|t| t.id == me) {
            t.waits = waits;
        }
    }

    /// Whether nothing can ever happen again.
    fn stuck(&self) -> bool {
        let blocked = |waits: &Option<Vec<u64>>| waits.as_ref().is_some_and(|ids| ids.iter().any(|id| self.alive(*id)));
        blocked(&self.main_waits) && self.tasks.iter().all(|t| t.active() && (t.paused.load(Ordering::Acquire) || blocked(&t.waits)))
    }
}

type ChangeHook = Box<dyn Fn(Vec<TaskInfo>) + Send + Sync>;

pub struct Tasks {
    /// The stop signal of the whole run.
    control: Arc<Control>,
    state: Mutex<State>,
    changed: Condvar,
    on_change: Option<ChangeHook>,
}

impl Tasks {
    /// `on_change` gets the running tasks whenever they change. It must not call back.
    pub fn new(control: &Arc<Control>, on_change: Option<ChangeHook>) -> Arc<Tasks> {
        let tasks = Arc::new(Tasks { control: control.clone(), state: Mutex::default(), changed: Condvar::new(), on_change });
        let weak = Arc::downgrade(&tasks);
        control.on_stop(move || {
            if let Some(tasks) = weak.upgrade() {
                tasks.close();
            }
        });
        tasks
    }

    fn report(&self, s: &State) {
        if let Some(hook) = &self.on_change {
            hook(s.tasks.iter().map(|t| TaskInfo { id: t.id, name: t.label.clone(), paused: t.paused.load(Ordering::Acquire) }).collect());
        }
    }

    /* ---- Beginning and ending ---- */

    /// `caller` is the stop signal of whoever starts the task.
    pub fn begin(&self, name: &Arc<str>, again: Again, until_main: bool, caller: &Control) -> Begin {
        let mut s = self.state.lock();
        loop {
            if s.closed || caller.stopped() {
                return Begin::Stopped;
            }
            let named = |t: &&Task| same(&t.name, name);
            if again == Again::Leave && s.tasks.iter().filter(named).any(Task::active) {
                return Begin::Running;
            }
            if again == Again::Restart {
                s.tasks.iter().filter(named).for_each(|t| t.control.stop());
                self.changed.notify_all();
                if caller.stopped() && s.tasks.len() >= MAX_TASKS {
                    return Begin::Stopped;
                }
            }
            if s.tasks.len() < MAX_TASKS {
                break;
            }
            if s.tasks.iter().all(Task::active) {
                return Begin::Full;
            }
            // Some are about to end.
            self.changed.wait(&mut s);
        }
        let after = if again == Again::Another { Vec::new() } else { s.pick(Some(name), MAIN) };
        let free = |label: &str| !s.tasks.iter().any(|t| t.active() && *t.label == *label);
        let label = if free(name) { name.clone() } else { (2..).map(|n| format!("{name} #{n}")).find(|l| free(l)).unwrap_or_default().into() };
        s.last += 1;
        let ticket = Ticket { id: s.last, label, control: Arc::default(), paused: Arc::default(), after };
        s.tasks.push(Task {
            id: ticket.id,
            name: name.clone(),
            label: ticket.label.clone(),
            control: ticket.control.clone(),
            paused: ticket.paused.clone(),
            until_main,
            waits: None,
        });
        self.report(&s);
        drop(s);
        // Paused in the debugger, a restarted task has to notice that it was stopped.
        self.control.notify();
        Begin::Started(ticket)
    }

    /// The task is gone: its keys are released and its results are stored.
    pub fn finish(&self, id: u64) {
        let mut s = self.state.lock();
        s.tasks.retain(|t| t.id != id);
        s.queue.retain(|q| *q != id);
        if s.holder.is_some_and(|(holder, _)| holder == id) {
            s.holder = None;
        }
        self.report(&s);
        self.changed.notify_all();
    }

    /// Ends the whole run. The first reason counts.
    pub fn end(&self, end: End) {
        self.state.lock().end.get_or_insert(end);
        self.control.stop();
    }

    pub fn take_end(&self) -> Option<End> {
        self.state.lock().end.take()
    }

    /// Stops all tasks and starts no more.
    pub fn close(&self) {
        let mut s = self.state.lock();
        s.closed = true;
        s.tasks.iter().for_each(|t| t.control.stop());
        self.changed.notify_all();
    }

    /* ---- Requests ---- */

    /// Stops one task, for the interface.
    pub fn stop_one(&self, id: u64) {
        self.stop_these(&[id]);
    }

    fn stop_these(&self, ids: &[u64]) {
        let s = self.state.lock();
        s.tasks.iter().filter(|t| ids.contains(&t.id)).for_each(|t| t.control.stop());
        self.changed.notify_all();
        drop(s);
        self.control.notify();
    }

    /// Stops tasks and waits until they are gone. Returns how many there were.
    pub fn stop(&self, name: Option<&str>, me: u64, control: &Control) -> usize {
        let ids = self.state.lock().pick(name, me);
        self.stop_these(&ids);
        let others: Vec<u64> = ids.iter().copied().filter(|id| *id != me).collect();
        self.wait_gone(&others, control);
        ids.len()
    }

    /// Returns how many tasks this changed.
    pub fn pause(&self, name: Option<&str>, me: u64, paused: bool) -> usize {
        let s = self.state.lock();
        let ids = s.pick(name, me);
        let changed = s.tasks.iter().filter(|t| ids.contains(&t.id) && t.paused.swap(paused, Ordering::AcqRel) != paused).count();
        if changed > 0 {
            self.report(&s);
            self.changed.notify_all();
        }
        changed
    }

    pub fn running(&self, name: &str) -> bool {
        self.state.lock().tasks.iter().any(|t| t.active() && same(&t.name, name))
    }

    /// Name of a running task; `None` for the main script.
    pub fn label(&self, id: u64) -> Option<Arc<str>> {
        self.state.lock().tasks.iter().find(|t| t.id == id).map(|t| t.label.clone())
    }

    pub fn count(&self) -> usize {
        self.state.lock().tasks.iter().filter(|t| t.active()).count()
    }

    /* ---- Waiting ---- */

    /// Holds a paused task until it is resumed or stopped.
    pub fn wait_while_paused(&self, paused: &AtomicBool, control: &Control) {
        let mut s = self.state.lock();
        while paused.load(Ordering::Acquire) && !control.stopped() {
            self.changed.wait(&mut s);
        }
    }

    /// False when `control` was stopped first.
    pub fn wait_gone(&self, ids: &[u64], control: &Control) -> bool {
        let mut s = self.state.lock();
        while ids.iter().any(|id| s.alive(*id)) {
            if control.stopped() {
                return false;
            }
            self.changed.wait(&mut s);
        }
        !control.stopped()
    }

    /// Waits for the tasks that match now, not for later ones. `left` tells
    /// how much time remains, `None` means that there is no limit.
    pub fn wait(&self, name: Option<&str>, me: u64, control: &Control, left: impl Fn() -> Option<Duration>) -> Waited {
        let mut s = self.state.lock();
        let ids: Vec<u64> = s.pick(name, me).into_iter().filter(|id| *id != me).collect();
        let result = loop {
            if control.stopped() {
                break Waited::Stopped;
            }
            if !ids.iter().any(|id| s.alive(*id)) {
                break Waited::Done;
            }
            let left = left();
            if left.is_some_and(|t| t.is_zero()) {
                break Waited::TimedOut;
            }
            s.set_waits(me, left.is_none().then(|| ids.clone()));
            match left {
                None if s.stuck() => break Waited::Stuck,
                None => self.changed.wait(&mut s),
                Some(time) => drop(self.changed.wait_for(&mut s, time)),
            }
        };
        s.set_waits(me, None);
        result
    }

    /// The main script is done: stops the tasks that end with it. Returns the names of the others.
    pub fn main_done(&self) -> Vec<Arc<str>> {
        let s = self.state.lock();
        s.tasks.iter().filter(|t| t.until_main).for_each(|t| t.control.stop());
        self.changed.notify_all();
        let rest = s.tasks.iter().filter(|t| t.active()).map(|t| t.label.clone()).collect();
        drop(s);
        self.control.notify();
        rest
    }

    /// Waits for the tasks that outlive the main script.
    pub fn wait_rest(&self) -> Rest {
        let mut s = self.state.lock();
        let mut told = false;
        loop {
            if self.control.stopped() {
                return Rest::Stopped;
            }
            // Those that end with the main script may have been started later by others.
            if s.tasks.iter().all(|t| t.until_main || !t.active()) {
                return Rest::Done;
            }
            s.main_waits = Some(s.tasks.iter().map(|t| t.id).collect());
            // Tasks that wait for each other find out themselves, and fail.
            if s.stuck() && s.tasks.iter().all(|t| t.waits.is_none()) {
                return Rest::Paused(s.tasks.iter().map(|t| t.label.clone()).collect());
            }
            if !std::mem::replace(&mut told, true) {
                self.changed.notify_all();
            }
            self.changed.wait(&mut s);
        }
    }

    /* ---- Mouse and keyboard ---- */

    /// Waits for the turn to use mouse and keyboard, first come, first served.
    /// Can be nested. False when `control` was stopped instead.
    pub fn take_input(&self, me: u64, control: &Control) -> bool {
        self.take_input_times(me, 1, control)
    }

    fn take_input_times(&self, me: u64, times: usize, control: &Control) -> bool {
        let mut s = self.state.lock();
        if let Some((_, depth)) = s.holder.as_mut().filter(|(holder, _)| *holder == me) {
            *depth += times;
            return true;
        }
        if s.holder.is_none() && s.queue.is_empty() {
            s.holder = Some((me, times));
            return true;
        }
        s.queue.push_back(me);
        loop {
            if control.stopped() {
                s.queue.retain(|q| *q != me);
                self.changed.notify_all();
                return false;
            }
            if s.holder.is_none() && s.queue.front() == Some(&me) {
                s.queue.pop_front();
                s.holder = Some((me, times));
                return true;
            }
            self.changed.wait(&mut s);
        }
    }

    pub fn release_input(&self, me: u64) {
        let mut s = self.state.lock();
        let Some((holder, depth)) = &mut s.holder else { return };
        if *holder != me {
            return;
        }
        *depth -= 1;
        if *depth == 0 {
            s.holder = None;
            if !s.queue.is_empty() {
                self.changed.notify_all();
            }
        }
    }

    /// Runs `work` without the turn, so that others can use mouse and keyboard
    /// meanwhile. False when `control` was stopped before the turn came back.
    pub fn without_input(&self, me: u64, control: &Control, work: impl FnOnce()) -> bool {
        let times = {
            let mut s = self.state.lock();
            let held = s.holder.filter(|(holder, _)| *holder == me);
            if held.is_some() {
                s.holder = None;
                self.changed.notify_all();
            }
            held.map(|(_, depth)| depth)
        };
        work();
        times.is_none_or(|times| self.take_input_times(me, times, control))
    }
}
