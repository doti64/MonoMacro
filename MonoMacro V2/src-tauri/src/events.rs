//! Events for the user interface.
//!
//! The UI asks for them instead of having them pushed: a macro never waits for
//! the UI, a UI that hangs or was closed costs no memory, and one that was
//! reloaded can pick up a run where it is.

use monomacro_core::tasks::{TaskInfo, MAIN};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value as Json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

/// Older events are dropped. Far more than the UI shows of a log.
const CAPACITY: usize = 6000;
/// Collects events that come in quick succession; the UI shows about 30 changes per second.
const GATHER: Duration = Duration::from_millis(30);
const MAX_WAIT: Duration = Duration::from_secs(20);

#[derive(Default)]
struct State {
    queue: VecDeque<Json>,
    /// Sequence number of the event after the newest one.
    next: u64,
    /// The `started` event of the active run and its latest `resumed` event. A UI
    /// that was reloaded needs them, however old they are.
    started: Option<(u64, Json)>,
    resumed: Option<(u64, Json)>,
    /// Steps that are being executed, by task. They change too fast to report each one.
    nodes: BTreeMap<u64, Arc<str>>,
    tasks: Vec<TaskInfo>,
    /// Changes with `nodes` and `tasks`.
    node_version: u64,
    waiting: bool,
}

#[derive(Default)]
pub struct Events {
    state: Mutex<State>,
    changed: Notify,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    events: Vec<Json>,
    /// Pass this as `after` to get what follows.
    next: u64,
    /// Number of events that were dropped before the UI asked for them.
    lost: u64,
    /// Current step of the main script.
    node: Option<Arc<str>>,
    tasks: Vec<ActiveTask>,
    node_version: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTask {
    #[serde(flatten)]
    info: TaskInfo,
    node_id: Option<Arc<str>>,
}

impl Events {
    fn wake(&self, state: &mut State) {
        if std::mem::take(&mut state.waiting) {
            self.changed.notify_waiters();
            self.changed.notify_one();
        }
    }

    pub fn push(&self, event: Json) {
        let mut s = self.state.lock();
        match event["type"].as_str() {
            Some("started") => s.started = Some((s.next, event.clone())),
            Some("resumed") => s.resumed = Some((s.next, event.clone())),
            Some("finished") => {
                s.started = None;
                s.resumed = None;
                s.nodes.clear();
                s.tasks.clear();
                s.node_version += 1;
            }
            _ => {}
        }
        s.queue.push_back(event);
        s.next += 1;
        if s.queue.len() > CAPACITY {
            s.queue.pop_front();
        }
        self.wake(&mut s);
    }

    pub fn node(&self, task: u64, id: &Arc<str>, enter: bool) {
        let mut s = self.state.lock();
        if enter {
            s.nodes.insert(task, id.clone());
        } else if s.nodes.get(&task) == Some(id) {
            s.nodes.remove(&task);
        }
        s.node_version += 1;
        self.wake(&mut s);
    }

    pub fn tasks(&self, tasks: Vec<TaskInfo>) {
        let mut s = self.state.lock();
        s.nodes.retain(|id, _| *id == MAIN || tasks.iter().any(|t| t.id == *id));
        s.tasks = tasks;
        s.node_version += 1;
        self.wake(&mut s);
    }

    /// Where a UI that has just loaded begins: with the active run, if any.
    pub fn start(&self) -> u64 {
        let s = self.state.lock();
        s.started.as_ref().map_or(s.next, |(at, _)| *at)
    }

    /// Waits until something happened after `after`.
    pub async fn next(&self, after: u64, node_version: u64) -> Batch {
        let deadline = tokio::time::Instant::now() + MAX_WAIT;
        loop {
            let changed = self.changed.notified();
            {
                let mut s = self.state.lock();
                if s.next > after || s.node_version != node_version {
                    break;
                }
                s.waiting = true;
            }
            if tokio::time::timeout_at(deadline, changed).await.is_err() {
                break;
            }
        }
        tokio::time::sleep(GATHER).await;
        let s = self.state.lock();
        let oldest = s.next - s.queue.len() as u64;
        let from = after.clamp(oldest, s.next);
        let kept = [&s.started, &s.resumed].into_iter().flatten().filter(|(at, _)| (after..oldest).contains(at));
        let mut events: Vec<Json> = kept.map(|(_, event)| event.clone()).collect();
        events.extend(s.queue.iter().skip((from - oldest) as usize).cloned());
        Batch {
            events,
            next: s.next,
            lost: oldest.saturating_sub(after),
            node: s.nodes.get(&MAIN).cloned(),
            tasks: s.tasks.iter().map(|t| ActiveTask { info: t.clone(), node_id: s.nodes.get(&t.id).cloned() }).collect(),
            node_version: s.node_version,
        }
    }
}

/// Lines per second a macro may log for long, and how many at once.
const LOG_RATE: f64 = 500.0;
const LOG_BURST: f64 = 2000.0;

/// Limits how much a macro that loops without waiting can log.
pub struct LogLimit {
    left: f64,
    at: std::time::Instant,
    skipped: u64,
}

impl LogLimit {
    pub fn new() -> Self {
        LogLimit { left: LOG_BURST, at: std::time::Instant::now(), skipped: 0 }
    }

    pub fn allow(&mut self) -> bool {
        let now = std::time::Instant::now();
        self.left = (self.left + (now - self.at).as_secs_f64() * LOG_RATE).min(LOG_BURST);
        self.at = now;
        if self.left < 1.0 {
            self.skipped += 1;
            // Pause until a good part fits again, instead of showing random single lines.
            if self.left >= 0.0 {
                self.left = -LOG_RATE;
            }
            return false;
        }
        self.left -= 1.0;
        true
    }

    /// Text about lines that were left out since the last call.
    pub fn report(&mut self) -> Option<String> {
        let n = std::mem::take(&mut self.skipped);
        let lines = monomacro_core::util::thousands(n);
        (n > 0).then(|| format!("{lines} more log lines were skipped because the macro logs too fast."))
    }
}

pub fn log_event(run_id: &str, task: Option<&str>, level: &str, node: Option<&str>, message: &str, elapsed: Duration) -> Json {
    let mut event = json!({
        "type": "log", "runId": run_id, "level": level, "message": message,
        "elapsedMs": elapsed.as_millis() as u64, "time": chrono::Utc::now().timestamp_millis(),
    });
    if let Some(node) = node {
        event["nodeId"] = node.into();
    }
    if let Some(task) = task {
        event["task"] = task.into();
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn batches_and_reattaching() {
        let e = Events::default();
        e.push(json!({ "type": "x" }));
        assert_eq!(e.start(), 1);
        e.push(json!({ "type": "started" }));
        e.push(json!({ "type": "log" }));
        assert_eq!(e.start(), 1, "a new UI gets the active run from its start");
        let b = wait(e.next(1, 0));
        assert_eq!((b.events.len(), b.next, b.lost), (2, 3, 0));
        e.push(json!({ "type": "finished" }));
        assert_eq!(e.start(), 4);
    }

    #[test]
    fn a_ui_that_stopped_asking_costs_nothing() {
        let e = Events::default();
        for i in 0..CAPACITY + 50 {
            e.push(json!({ "type": "log", "i": i }));
        }
        let b = wait(e.next(10, 0));
        assert_eq!((b.events.len(), b.lost), (CAPACITY, 40));
        assert_eq!(b.events[0]["i"], 50);
    }

    #[test]
    fn a_reloaded_ui_learns_about_a_long_run() {
        let e = Events::default();
        e.push(json!({ "type": "started" }));
        for _ in 0..3 * CAPACITY {
            e.push(json!({ "type": "log" }));
        }
        let b = wait(e.next(e.start(), 0));
        assert_eq!((b.events.len(), &b.events[0]["type"]), (CAPACITY + 1, &json!("started")));
        let b = wait(e.next(b.next - 1, 0));
        assert_eq!(b.events.len(), 1);
    }

    #[test]
    fn waiting_ends_when_something_happens() {
        let e = Arc::new(Events::default());
        let e2 = e.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            e2.node(MAIN, &"n".into(), true);
        });
        let b = wait(e.next(0, 0));
        assert_eq!(b.node.as_deref(), Some("n"));
        t.join().unwrap();
    }

    #[test]
    fn tasks_and_their_steps() {
        let e = Events::default();
        let task = |id| TaskInfo { id, name: "t".into(), paused: false };
        e.tasks(vec![task(1), task(2)]);
        e.node(1, &"a".into(), true);
        e.node(2, &"b".into(), true);
        e.node(MAIN, &"m".into(), true);
        let b = json!(wait(e.next(0, 0)));
        assert_eq!((&b["node"], &b["tasks"]), (&json!("m"), &json!([{ "id": 1, "name": "t", "paused": false, "nodeId": "a" }, { "id": 2, "name": "t", "paused": false, "nodeId": "b" }])));
        e.tasks(vec![task(2)]);
        assert_eq!(e.state.lock().nodes.len(), 2);
        e.push(json!({ "type": "finished" }));
        let b = json!(wait(e.next(0, 0)));
        assert_eq!((&b["node"], &b["tasks"]), (&json!(null), &json!([])));
    }

    #[test]
    fn logging_is_limited() {
        let mut limit = LogLimit::new();
        let allowed = (0..10_000).filter(|_| limit.allow()).count();
        assert!((2000..2200).contains(&allowed), "{allowed}");
        assert!(limit.report().unwrap().contains("more log lines were skipped"));
        assert_eq!(limit.report(), None);
    }
}
