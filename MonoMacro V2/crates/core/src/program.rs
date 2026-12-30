//! Compiles a macro into the form the engine runs: connections become
//! indices, variables become slots, and expressions, parameters and log
//! summaries are prepared once instead of on every execution.

use crate::actions::{self, ActionDef, Field, FieldKind, Op, Role};
use crate::condition::{parse_hex, Condition};
use crate::expr::{Expr, Slot, Value, ValueType};
use crate::model::{Action, Asset, Body, Macro, ScriptInfo, Variable};
use crate::modules::Call;
use crate::tasks::Again;
use crate::tags;
use crate::util::{js_round, loose_num, text, texts, Params};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub type Source = Result<Expr, String>;

pub struct SlotDef {
    pub name: Arc<str>,
    pub kind: ValueType,
    pub initial: Value,
}

pub struct Program {
    pub name: String,
    /// The main script is at index 0.
    pub scripts: Vec<ScriptCode>,
    pub shared: Vec<SlotDef>,
    pub assets: Vec<Asset>,
    pub repeat: u64,
    pub repeat_delay: f64,
}

pub struct ScriptCode {
    pub id: Arc<str>,
    pub name: String,
    /// Other tasks cannot use mouse and keyboard while this runs.
    pub keep_input: bool,
    pub first: Option<usize>,
    pub steps: Vec<Step>,
    pub locals: Vec<SlotDef>,
    pub inputs: Vec<Io>,
    pub outputs: Vec<Io>,
}

/// An input or output: its id and the local variable that holds it.
pub struct Io {
    pub id: String,
    pub name: String,
    pub slot: usize,
}

pub struct Step {
    pub id: Arc<str>,
    pub kind: String,
    pub def: &'static ActionDef,
    pub enabled: bool,
    pub next: Option<usize>,
    pub work: Work,
    /// For steps that let the macro go on when they fail.
    pub on_error: Option<Recover>,
}

pub struct Recover {
    /// Variable for the message; empty text when the step succeeds.
    pub store: Option<(Arc<str>, Slot)>,
}

pub enum Work {
    Action(ActionCode),
    If { condition: Test, then: Option<usize>, otherwise: Option<usize> },
    Loop { spec: LoopCode, condition: Test, body: Option<usize> },
    Call(CallCode),
    Break,
    Continue,
    Return,
    Stop,
}

pub enum ActionCode {
    Fixed(Prepared),
    Computed(Computed),
}

/// Parameters that are partly calculated at runtime.
pub struct Computed {
    pub params: Params,
    pub fields: Vec<(&'static Field, Source)>,
}

pub struct Prepared {
    pub summary: String,
    pub run: Result<Run, String>,
}

pub enum Run {
    Op(Op),
    Set { name: Arc<str>, slot: Slot, value: Source },
    /// With the image variables it uses and those for its results, by parameter key.
    Module { call: Call, images: Vec<(Arc<str>, Slot)>, outputs: Vec<(&'static str, Arc<str>, Slot)> },
}

pub enum LoopCode {
    Fixed(LoopSpec),
    Computed(Computed),
}

#[derive(Clone, Copy)]
pub struct LoopSpec {
    pub mode: LoopMode,
    pub count: u64,
    /// 0 = unlimited.
    pub max_iterations: u64,
    pub interval: f64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LoopMode {
    Count,
    While,
    Infinite,
}

impl LoopSpec {
    pub fn read(p: &Params) -> LoopSpec {
        let whole = |key: &str, fallback: f64, max: f64| js_round(loose_num(p.get(key), fallback)).clamp(0.0, max);
        LoopSpec {
            mode: match text(p, "mode", "count") {
                "count" => LoopMode::Count,
                "while" => LoopMode::While,
                _ => LoopMode::Infinite,
            },
            count: whole("count", 0.0, 1_000_000.0) as u64,
            max_iterations: whole("maxIterations", 100_000.0, 10_000_000.0) as u64,
            interval: whole("intervalMs", 0.0, 600_000.0),
        }
    }
}

pub enum Test {
    Expr { source: String, expr: Source },
    Chance(f64),
    Pixel { x: i32, y: i32, color: String, want: [u8; 3], tolerance: f64 },
}

pub struct CallCode {
    /// `None` when the called script no longer exists.
    pub target: Option<usize>,
    /// Input number → expression.
    pub args: Vec<(usize, Source)>,
    /// Output number → variable of the caller.
    pub results: Vec<(usize, Arc<str>, Slot)>,
    /// For calls that start a task.
    pub task: Option<TaskCode>,
}

pub struct TaskCode {
    pub name: Arc<str>,
    pub again: Again,
    /// When it fails, only the task ends and not the macro.
    pub alone: bool,
    /// Ends when the main script does.
    pub until_main: bool,
}

/* ---- Variables ---- */

/// Names visible in a script. Its own variables hide shared ones.
pub struct Scope<'a> {
    locals: &'a [SlotDef],
    shared: &'a [SlotDef],
}

impl Scope<'_> {
    pub fn slot(&self, name: &str) -> Slot {
        let find = |list: &[SlotDef]| list.iter().position(|s| &*s.name == name);
        find(self.locals).map(Slot::Local).or_else(|| find(self.shared).map(Slot::Shared)).or_else(|| tags::find(name).map(Slot::Tag)).unwrap_or(Slot::Unknown)
    }

    pub fn parse(&self, source: &str) -> Source {
        let mut expr = Expr::parse(source)?;
        expr.each_var(&mut |name, slot| *slot = self.slot(name));
        Ok(expr)
    }

    fn outputs(&self, kind: &str, params: &Params) -> Vec<(&'static str, Arc<str>, Slot)> {
        let chosen = actions::def(kind).fields.iter().filter(|f| matches!(f.kind, FieldKind::Output | FieldKind::ImageOutput));
        chosen.map(|f| (f.key, text(params, f.key, ""))).filter(|(_, name)| !name.is_empty()).map(|(key, name)| (key, name.into(), self.slot(name))).collect()
    }

    fn images(&self, kind: &str, params: &Params) -> Vec<(Arc<str>, Slot)> {
        let fields = actions::def(kind).fields.iter().filter(|f| matches!(f.kind, FieldKind::Images(_)));
        fields.flat_map(|f| texts(params, f.key)).map(|name| (name.into(), self.slot(name))).collect()
    }

    fn recover(&self, def: &ActionDef, params: &Params) -> Option<Recover> {
        (def.field("onError").is_some() && text(params, "onError", "") == "continue").then(|| {
            let name = text(params, "errorTo", "");
            Recover { store: (!name.is_empty()).then(|| (name.into(), self.slot(name))) }
        })
    }

    pub fn prepare(&self, kind: &str, params: &Params) -> Prepared {
        let run = actions::build(kind, params).map(|op| match op {
            Op::SetVariable { name, source } => Run::Set { slot: self.slot(&name), value: self.parse(&source), name },
            Op::Module(call) => Run::Module { call, images: self.images(kind, params), outputs: self.outputs(kind, params) },
            op => Run::Op(op),
        });
        Prepared { summary: actions::summary(kind, params), run }
    }
}

fn slots<'a>(vars: impl Iterator<Item = &'a Variable>) -> Vec<SlotDef> {
    let mut out: Vec<SlotDef> = Vec::new();
    for v in vars {
        let def = SlotDef { name: v.name.as_str().into(), kind: v.kind, initial: v.value.clone() };
        match out.iter_mut().find(|s| *s.name == *v.name) {
            Some(existing) => *existing = def,
            None => out.push(def),
        }
    }
    out
}

/* ---- Compiling ---- */

impl Program {
    pub fn compile(mac: &Macro) -> Program {
        let targets: HashMap<&str, usize> = mac.all_scripts().enumerate().map(|(i, (info, _))| (info.id.as_str(), i)).collect();
        let shared = slots(mac.variables.iter());
        let scripts = mac.all_scripts().map(|(info, body)| script(mac, info, body, &shared, &targets)).collect();
        Program {
            name: mac.name.clone(),
            scripts,
            shared,
            assets: mac.assets.clone(),
            repeat: js_round(mac.settings.repeat).max(0.0) as u64,
            repeat_delay: mac.settings.repeat_delay_ms.max(0.0),
        }
    }

    pub fn scope<'a>(&'a self, locals: &'a [SlotDef]) -> Scope<'a> {
        Scope { locals, shared: &self.shared }
    }
}

fn script(mac: &Macro, info: &ScriptInfo, body: &Body, shared: &[SlotDef], targets: &HashMap<&str, usize>) -> ScriptCode {
    let locals = slots(info.inputs.iter().chain(&info.outputs).chain(&info.variables));
    let scope = Scope { locals: &locals, shared };
    let io = |vars: &[Variable]| -> Vec<Io> {
        vars.iter()
            .filter_map(|v| Some(Io { id: v.id.clone(), name: v.name.clone(), slot: locals.iter().position(|s| *s.name == *v.name)? }))
            .collect()
    };

    let index: HashMap<&str, usize> = body.actions.iter().enumerate().map(|(i, a)| (a.id.as_str(), i)).collect();
    let mut links: HashMap<(&str, &str), Option<usize>> = HashMap::new();
    for c in &body.connections {
        links.entry((&c.from, &c.from_port)).or_insert_with(|| index.get(c.to.as_str()).copied());
    }
    let incoming: HashSet<&str> = body.connections.iter().map(|c| c.to.as_str()).collect();
    let mut roots: Vec<usize> = (0..body.actions.len()).filter(|i| !incoming.contains(body.actions[*i].id.as_str())).collect();
    roots.sort_by(|a, b| body.actions[*a].order.total_cmp(&body.actions[*b].order));

    let steps = body
        .actions
        .iter()
        .map(|a| {
            let def = actions::def(&a.kind);
            let link = |port: &str| links.get(&(a.id.as_str(), port)).copied().flatten();
            Step {
                id: a.id.as_str().into(),
                kind: a.kind.clone(),
                def,
                enabled: a.enabled,
                next: def.primary().and_then(link),
                on_error: scope.recover(def, &a.params),
                work: work(mac, a, def, &scope, targets, link),
            }
        })
        .collect::<Vec<_>>();

    ScriptCode {
        id: info.id.as_str().into(),
        name: info.name.clone(),
        keep_input: mac.scripts.iter().chain(&mac.operations).any(|s| s.info.id == info.id && s.keep_input),
        first: roots.first().copied().or(if steps.is_empty() { None } else { Some(0) }),
        steps,
        inputs: io(&info.inputs),
        outputs: io(&info.outputs),
        locals,
    }
}

fn work(
    mac: &Macro,
    a: &Action,
    def: &'static ActionDef,
    scope: &Scope,
    targets: &HashMap<&str, usize>,
    link: impl Fn(&str) -> Option<usize>,
) -> Work {
    let mut fields: Vec<_> = a.bindings().filter_map(|(key, src)| Some((def.field(key)?, scope.parse(src)))).collect();
    let tagged: Vec<_> = a.tag_texts(def).filter_map(|(field, text)| Some((field, Ok(tags::template(text, |name| scope.slot(name))?)))).collect();
    fields.extend(tagged);
    let computed = !fields.is_empty();
    match def.role {
        Role::Action if computed => Work::Action(ActionCode::Computed(Computed { params: a.params.clone(), fields })),
        Role::Action => Work::Action(ActionCode::Fixed(scope.prepare(&a.kind, &a.params))),
        Role::If => Work::If { condition: test(&a.params, scope), then: link("true"), otherwise: link("false") },
        Role::Loop => Work::Loop {
            spec: if computed {
                LoopCode::Computed(Computed { params: a.params.clone(), fields })
            } else {
                LoopCode::Fixed(LoopSpec::read(&a.params))
            },
            condition: test(&a.params, scope),
            body: link("body"),
        },
        Role::Call => {
            let target = targets.get(a.call_target()).copied();
            let info = mac.script(a.call_target()).map(|(info, _)| info);
            let entries = |vars: fn(&ScriptInfo) -> &[Variable], map: &'static str| {
                let list = info.map(vars).unwrap_or_default();
                list.iter().enumerate().filter_map(move |(i, v)| Some((i, a.call_entry(map, &v.id)?)))
            };
            Work::Call(CallCode {
                target,
                args: entries(|s| &s.inputs, "args").map(|(i, src)| (i, scope.parse(src))).collect(),
                results: entries(|s| &s.outputs, "results").map(|(i, name)| (i, name.into(), scope.slot(name))).collect(),
                task: mac.task_name(a).map(|name| TaskCode {
                    name: name.into(),
                    again: match text(&a.params, "taskAgain", "") {
                        "restart" => Again::Restart,
                        "another" => Again::Another,
                        _ => Again::Leave,
                    },
                    alone: text(&a.params, "taskError", "") == "continue",
                    until_main: text(&a.params, "taskEnd", "") == "stop",
                }),
            })
        }
        Role::Break => Work::Break,
        Role::Continue => Work::Continue,
        Role::Return => Work::Return,
        Role::Stop => Work::Stop,
    }
}

fn test(params: &Params, scope: &Scope) -> Test {
    match Condition::read(params) {
        Condition::Expr(source) => Test::Expr { expr: scope.parse(&source), source },
        Condition::Chance(chance) => Test::Chance(chance),
        Condition::Pixel { x, y, color, tolerance } => {
            Test::Pixel { x, y, want: parse_hex(&color).unwrap_or([255; 3]), color: color.to_uppercase(), tolerance }
        }
    }
}
