//! What each action type looks like (ports, parameters, defaults, summary,
//! validation) and its executable form. The editor's descriptions live in
//! `src/core/actions`; both sides must agree on types, parameters and limits.

use crate::expr::{Expr, Value};
use crate::modules;
use crate::keys::{parse_combo, Combo, Key};
use crate::util::{flag, format_ms, js_number, js_round, loose_num, num, text, truncate, Params};
use serde_json::{json, Value as Json};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Action,
    If,
    Loop,
    Break,
    Continue,
    Stop,
    Call,
    Return,
}

pub struct Port {
    pub id: &'static str,
    pub nested: bool,
}

#[derive(Clone, Copy)]
pub enum FieldKind {
    Number { min: f64, max: f64, integer: bool },
    Text,
    Select(&'static [&'static str]),
    Checkbox,
    Color,
    Condition,
    Variable,
    Expression,
    Asset,
    /// A variable that receives a value; may be left empty.
    Output,
    /// The same for an image.
    ImageOutput,
    /// Names of image variables, at most this many.
    Images(usize),
    /// Id of a webhook in the settings.
    Webhook,
    /// Name of a task; empty means all.
    Task,
    /// File name of an application whose memory the user lets macros read.
    App,
}

pub struct Field {
    pub key: &'static str,
    pub label: &'static str,
    pub kind: FieldKind,
}

pub struct ActionDef {
    pub kind: &'static str,
    pub title: &'static str,
    pub role: Role,
    pub outputs: &'static [Port],
    pub fields: &'static [Field],
}

impl ActionDef {
    /// The "next step at the same level" port. It is always the last one.
    pub fn primary(&self) -> Option<&'static str> {
        self.outputs.iter().find(|p| !p.nested).map(|p| p.id)
    }

    pub fn has_output(&self, port: &str) -> bool {
        self.outputs.iter().any(|p| p.id == port)
    }

    pub fn field(&self, key: &str) -> Option<&'static Field> {
        self.fields.iter().find(|f| f.key == key)
    }
}

const NEXT: &[Port] = &[Port { id: "out", nested: false }];
const NO_LIMIT: f64 = f64::INFINITY;

pub(crate) const fn field(key: &'static str, label: &'static str, kind: FieldKind) -> Field {
    Field { key, label, kind }
}
pub(crate) const fn int(key: &'static str, label: &'static str, min: f64, max: f64) -> Field {
    field(key, label, FieldKind::Number { min, max, integer: true })
}
const fn px(key: &'static str, label: &'static str) -> Field {
    int(key, label, -NO_LIMIT, NO_LIMIT)
}
const fn duration(max: f64) -> Field {
    field("duration", "Duration", FieldKind::Number { min: 0.0, max, integer: false })
}
pub(crate) const fn action(kind: &'static str, title: &'static str, fields: &'static [Field]) -> ActionDef {
    ActionDef { kind, title, role: Role::Action, outputs: NEXT, fields }
}
const fn jump(kind: &'static str, title: &'static str, role: Role) -> ActionDef {
    ActionDef { kind, title, role, outputs: &[], fields: &[] }
}

const BUTTON: Field = field("button", "Button", FieldKind::Select(&["left", "right", "middle"]));
const CURVE: Field = field("curve", "Curve", FieldKind::Select(&["smooth", "linear"]));
const CONDITION: Field = field("condition", "Condition", FieldKind::Condition);
const TASK: Field = field("task", "Task", FieldKind::Task);
const KEY: Field = field("key", "Key / combo", FieldKind::Text);

static ACTIONS: &[ActionDef] = &[
    action("mouse.move", "Move cursor", &[px("x", "X position"), px("y", "Y position"), duration(3_600_000.0), CURVE]),
    action("mouse.move_relative", "Move cursor relatively", &[px("dx", "Offset X"), px("dy", "Offset Y"), duration(3_600_000.0), CURVE]),
    action(
        "mouse.click",
        "Click",
        &[
            BUTTON,
            int("count", "Click count", 1.0, 100.0),
            int("holdMs", "Hold time", 0.0, 60_000.0),
            int("intervalMs", "Interval between clicks", 0.0, 60_000.0),
            field("moveFirst", "Move cursor to position first", FieldKind::Checkbox),
            px("x", "X position"),
            px("y", "Y position"),
        ],
    ),
    action("mouse.down", "Hold mouse button", &[BUTTON]),
    action("mouse.up", "Release mouse button", &[BUTTON]),
    action(
        "mouse.scroll",
        "Scroll wheel",
        &[
            field("direction", "Direction", FieldKind::Select(&["up", "down"])),
            int("amount", "Notches", 1.0, 100.0),
            int("intervalMs", "Delay between notches", 0.0, 5000.0),
        ],
    ),
    action(
        "mouse.drag",
        "Drag",
        &[
            px("x1", "Start X"),
            px("y1", "Start Y"),
            px("x2", "End X"),
            px("y2", "End Y"),
            BUTTON,
            int("duration", "Drag duration", 0.0, 600_000.0),
        ],
    ),
    action("key.press", "Press key", &[KEY, int("holdMs", "Hold time", 0.0, 60_000.0)]),
    action("key.down", "Hold key", &[KEY]),
    action("key.up", "Release key", &[KEY]),
    action("key.type", "Type text", &[field("text", "Text", FieldKind::Text), int("intervalMs", "Delay per character", 0.0, 2000.0)]),
    action("flow.wait", "Wait", &[int("ms", "Duration", 0.0, 3_600_000.0), int("jitterMs", "Random jitter (±)", 0.0, 600_000.0)]),
    ActionDef {
        kind: "flow.if",
        title: "If condition",
        role: Role::If,
        outputs: &[Port { id: "true", nested: true }, Port { id: "false", nested: true }, Port { id: "out", nested: false }],
        fields: &[CONDITION],
    },
    ActionDef {
        kind: "flow.loop",
        title: "Loop",
        role: Role::Loop,
        outputs: &[Port { id: "body", nested: true }, Port { id: "done", nested: false }],
        fields: &[
            field("mode", "Repeat mode", FieldKind::Select(&["count", "while", "infinite"])),
            int("count", "Iterations", 0.0, 1_000_000.0),
            CONDITION,
            int("maxIterations", "Safety limit", 0.0, 10_000_000.0),
            int("intervalMs", "Delay between iterations", 0.0, 600_000.0),
        ],
    },
    jump("flow.break", "Exit loop", Role::Break),
    jump("flow.continue", "Next iteration", Role::Continue),
    jump("flow.stop", "End macro", Role::Stop),
    action("flow.comment", "Comment", &[field("text", "Comment", FieldKind::Text)]),
    action(
        "flow.log",
        "Log message",
        &[field("message", "Message", FieldKind::Text), field("level", "Level", FieldKind::Select(&["info", "success", "warn"]))],
    ),
    action("var.set", "Set variable", &[field("name", "Variable", FieldKind::Variable), field("value", "Value", FieldKind::Expression)]),
    ActionDef { kind: "script.call", title: "Run script", role: Role::Call, outputs: NEXT, fields: &[] },
    jump("script.return", "Return", Role::Return),
    ActionDef { kind: "custom.run", title: "Custom operation", role: Role::Call, outputs: NEXT, fields: &[] },
    action("task.wait", "Wait for task", &[TASK, int("timeoutMs", "Wait at most", 0.0, 86_400_000.0), modules::ON_ERROR, modules::ERROR_TO]),
    action("task.stop", "Stop task", &[TASK]),
    action("task.pause", "Pause task", &[TASK]),
    action("task.resume", "Resume task", &[TASK]),
    action("system.open", "Open file or URL", &[field("target", "File, app or URL", FieldKind::Text)]),
    action("system.clipboard", "Copy to clipboard", &[field("text", "Text", FieldKind::Text)]),
    action("system.asset", "Copy asset to clipboard", &[field("asset", "Asset", FieldKind::Asset)]),
];

static UNKNOWN: ActionDef = action("", "Unknown action", &[]);

pub fn find(kind: &str) -> Option<&'static ActionDef> {
    ACTIONS.iter().chain(modules::ACTIONS).chain(modules::memory::ACTIONS).find(|d| d.kind == kind)
}

/// Definition lookup that never fails: unknown types look like a plain step.
pub fn def(kind: &str) -> &'static ActionDef {
    find(kind).unwrap_or(&UNKNOWN)
}

pub fn defaults(kind: &str) -> Params {
    let condition = json!({ "type": "pixel", "x": 0, "y": 0, "color": "#ffffff", "tolerance": 10, "chance": 50 });
    let value = match kind {
        "mouse.move" => json!({ "x": 0, "y": 0, "duration": 300, "curve": "smooth" }),
        "mouse.move_relative" => json!({ "dx": 0, "dy": 0, "duration": 200, "curve": "smooth" }),
        "mouse.click" => json!({ "button": "left", "count": 1, "holdMs": 50, "intervalMs": 80, "moveFirst": false, "x": 0, "y": 0 }),
        "mouse.down" | "mouse.up" => json!({ "button": "left" }),
        "mouse.scroll" => json!({ "direction": "down", "amount": 3, "intervalMs": 30 }),
        "mouse.drag" => json!({ "x1": 0, "y1": 0, "x2": 0, "y2": 0, "button": "left", "duration": 500 }),
        "key.press" => json!({ "key": "Space", "holdMs": 40 }),
        "key.down" | "key.up" => json!({ "key": "W" }),
        "key.type" => json!({ "text": "", "intervalMs": 35 }),
        "flow.wait" => json!({ "ms": 500, "jitterMs": 0 }),
        "flow.if" => json!({ "condition": condition }),
        "flow.loop" => json!({ "mode": "count", "count": 3, "condition": condition, "maxIterations": 100_000, "intervalMs": 0 }),
        "flow.comment" | "system.clipboard" => json!({ "text": "" }),
        "flow.log" => json!({ "message": "Checkpoint", "level": "info" }),
        "var.set" => json!({ "name": "", "value": "0" }),
        "script.call" | "custom.run" => json!({ "target": "", "args": {}, "results": {} }),
        "task.wait" => json!({ "task": "", "timeoutMs": 0, "onError": "stop", "errorTo": "" }),
        "task.stop" | "task.pause" | "task.resume" => json!({ "task": "" }),
        "system.open" => json!({ "target": "" }),
        "system.asset" => json!({ "asset": "" }),
        _ => modules::defaults(kind).unwrap_or_else(|| json!({})),
    };
    match value {
        Json::Object(map) => map,
        _ => Params::new(),
    }
}

/* ---- Computed parameters ---- */

/// Converts a computed value to what the parameter accepts.
pub fn to_param(field: &Field, value: &Value) -> Result<Json, String> {
    let shown = value.to_text();
    if matches!(value, Value::Image(_)) {
        return Err(format!("{} cannot be an image.", field.label));
    }
    match field.kind {
        FieldKind::Number { min, max, integer } => {
            let n = value.number()?.max(min).min(max);
            Ok(json!(if integer { js_round(n) } else { n }))
        }
        FieldKind::Checkbox => Ok(json!(value.truthy())),
        FieldKind::Select(options) if !options.contains(&&*shown) => {
            let list = options.iter().map(|o| format!("\"{o}\"")).collect::<Vec<_>>().join(", ");
            Err(format!("\"{shown}\" is not an option for {}. Use {list}.", field.label))
        }
        FieldKind::Color if crate::condition::parse_hex(&shown).is_none() => {
            Err(format!("\"{shown}\" is not a colour. Use a value like \"#ff0000\"."))
        }
        _ => Ok(json!(shown)),
    }
}

/* ---- Validation ---- */

fn combo(p: &Params) -> Result<Combo, String> {
    let key = text(p, "key", "");
    parse_combo(key).ok_or_else(|| {
        let shown = if key.is_empty() { "—" } else { key };
        format!("Invalid key \"{shown}\". Use a key name such as A, Space, F5, Enter or a combo like Ctrl+C.")
    })
}

/// Checks fixed parameters. Returns a readable problem.
pub fn validate(kind: &str, p: &Params) -> Option<String> {
    let need = |key: &str, message: &str| text(p, key, "").trim().is_empty().then(|| message.to_owned());
    match kind {
        "key.press" | "key.down" | "key.up" => combo(p).err(),
        "key.type" => text(p, "text", "").is_empty().then(|| "Enter the text to type.".into()),
        "flow.loop" => {
            let counted = text(p, "mode", "count") == "count";
            let ok = p.get("count").and_then(Json::as_f64).is_some_and(|n| n >= 1.0);
            (counted && !ok).then(|| "Loop iterations must be at least 1.".into())
        }
        "flow.log" => need("message", "Enter a message to log."),
        "var.set" if text(p, "name", "").is_empty() => Some("Choose a variable to set.".into()),
        "var.set" => Expr::parse(text(p, "value", "")).err(),
        "system.open" => need("target", "Enter a file path or URL to open."),
        "system.clipboard" => text(p, "text", "").is_empty().then(|| "Enter the text to copy.".into()),
        kind if modules::is_module(kind) => modules::build(kind, p).err(),
        "system.asset" => text(p, "asset", "").is_empty().then(|| "Choose an asset.".into()),
        _ => None,
    }
}

/* ---- Executable form ---- */

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Button {
    Left,
    Right,
    Middle,
}

impl Button {
    pub fn read(p: &Params) -> Button {
        match text(p, "button", "") {
            "right" => Button::Right,
            "middle" => Button::Middle,
            _ => Button::Left,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Button::Left => "left",
            Button::Right => "right",
            Button::Middle => "middle",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Action,
    Warn,
    Error,
    Success,
}

impl LogLevel {
    pub fn name(self) -> &'static str {
        match self {
            LogLevel::Info => "info",
            LogLevel::Action => "action",
            LogLevel::Warn => "warn",
            LogLevel::Error => "error",
            LogLevel::Success => "success",
        }
    }
}

/// An action with its parameters read, checked and limited.
#[derive(Clone, Debug)]
pub enum Op {
    Nothing,
    Log(LogLevel, String),
    SetVariable { name: Arc<str>, source: String },
    Move { x: f64, y: f64, duration: f64, smooth: bool },
    MoveBy { dx: f64, dy: f64, duration: f64, smooth: bool },
    Click { button: Button, count: u32, hold: f64, interval: f64, at: Option<(f64, f64)> },
    Button(Button, bool),
    Scroll { up: bool, amount: u32, interval: f64 },
    Drag { from: (f64, f64), to: (f64, f64), button: Button, duration: f64 },
    Press { keys: Vec<Key>, hold: f64 },
    /// Press (or release) keys in this order.
    Keys(Vec<Key>, bool),
    Type { text: String, interval: f64 },
    Wait { ms: f64, jitter: f64 },
    Open(String),
    CopyText(String),
    CopyAsset(String),
    Module(modules::Call),
    /// With the name of the task; `None` means all.
    Task(Option<String>, TaskRequest),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TaskRequest {
    /// With a time limit in milliseconds.
    Wait(Option<f64>),
    Stop,
    Pause(bool),
}

impl Op {
    /// Whether only one task at a time may do this. The clipboard counts too,
    /// because it is used together with the keys that paste.
    pub fn uses_input(&self) -> bool {
        match self {
            Op::Move { .. } | Op::MoveBy { .. } | Op::Click { .. } | Op::Button(..) | Op::Scroll { .. } | Op::Drag { .. } => true,
            Op::Press { .. } | Op::Keys(..) | Op::Type { .. } | Op::CopyText(_) | Op::CopyAsset(_) => true,
            Op::Nothing | Op::Log(..) | Op::SetVariable { .. } | Op::Wait { .. } | Op::Open(_) | Op::Module(_) | Op::Task(..) => false,
        }
    }
}

pub fn build(kind: &str, p: &Params) -> Result<Op, String> {
    let n = |key: &str| num(p, key, 0.0);
    let whole = |key: &str, fallback: f64, min: f64, max: f64| js_round(num(p, key, fallback)).clamp(min, max);
    let round = |key: &str| js_round(n(key));
    let travel = || js_round(n("duration")).clamp(0.0, 3_600_000.0);
    let smooth = || text(p, "curve", "smooth") == "smooth";
    let filled = |key: &str, message: &str| {
        let t = text(p, key, "");
        if t.is_empty() { Err(message.to_owned()) } else { Ok(t.to_owned()) }
    };
    let task = || Some(text(p, "task", "").trim().to_owned()).filter(|t| !t.is_empty());
    Ok(match kind {
        "mouse.move" => Op::Move { x: round("x"), y: round("y"), duration: travel(), smooth: smooth() },
        "mouse.move_relative" => Op::MoveBy { dx: n("dx"), dy: n("dy"), duration: travel(), smooth: smooth() },
        "mouse.click" => Op::Click {
            button: Button::read(p),
            count: whole("count", 1.0, 1.0, 100.0) as u32,
            hold: whole("holdMs", 0.0, 0.0, 60_000.0),
            interval: whole("intervalMs", 0.0, 0.0, 60_000.0),
            at: flag(p, "moveFirst").then(|| (round("x"), round("y"))),
        },
        "mouse.down" => Op::Button(Button::read(p), true),
        "mouse.up" => Op::Button(Button::read(p), false),
        "mouse.scroll" => Op::Scroll {
            up: text(p, "direction", "") == "up",
            amount: whole("amount", 1.0, 1.0, 100.0) as u32,
            interval: whole("intervalMs", 0.0, 0.0, 5000.0),
        },
        "mouse.drag" => Op::Drag { from: (round("x1"), round("y1")), to: (round("x2"), round("y2")), button: Button::read(p), duration: travel() },
        "key.press" => Op::Press { keys: combo(p)?.keys(), hold: whole("holdMs", 0.0, 0.0, 60_000.0) },
        "key.down" => Op::Keys(combo(p)?.keys(), true),
        "key.up" => Op::Keys(combo(p)?.keys().into_iter().rev().collect(), false),
        "key.type" => Op::Type { text: filled("text", "Enter the text to type.")?, interval: whole("intervalMs", 0.0, 0.0, 10_000.0) },
        "flow.wait" => Op::Wait { ms: n("ms").max(0.0), jitter: n("jitterMs").max(0.0) },
        "flow.comment" => Op::Nothing,
        "flow.log" => {
            let level = match text(p, "level", "info") {
                "success" => LogLevel::Success,
                "warn" => LogLevel::Warn,
                _ => LogLevel::Info,
            };
            Op::Log(level, text(p, "message", "").into())
        }
        "var.set" => Op::SetVariable { name: text(p, "name", "").into(), source: text(p, "value", "").into() },
        "task.wait" => Op::Task(task(), TaskRequest::Wait(Some(whole("timeoutMs", 0.0, 0.0, 86_400_000.0)).filter(|ms| *ms > 0.0))),
        "task.stop" => Op::Task(task(), TaskRequest::Stop),
        "task.pause" => Op::Task(task(), TaskRequest::Pause(true)),
        "task.resume" => Op::Task(task(), TaskRequest::Pause(false)),
        "system.open" => match text(p, "target", "").trim() {
            "" => return Err("Enter a file path or URL to open.".into()),
            target => Op::Open(target.into()),
        },
        "system.clipboard" => Op::CopyText(text(p, "text", "").into()),
        "system.asset" => Op::CopyAsset(text(p, "asset", "").into()),
        kind if modules::is_module(kind) => Op::Module(modules::build(kind, p)?),
        _ => return Err(format!("Action type \"{kind}\" is not installed in this version of MonoMacro.")),
    })
}

/// One line for the run log.
pub fn summary(kind: &str, p: &Params) -> String {
    let n = |key: &str| loose_num(p.get(key), 0.0);
    let i = |key: &str| js_number(js_round(n(key)));
    let signed = |key: &str| format!("{}{}", if js_round(n(key)) >= 0.0 { "+" } else { "" }, i(key));
    let travel = || if n("duration") > 0.0 { format!(" · {}", format_ms(n("duration"))) } else { " · instant".into() };
    let count = |key: &str| js_round(loose_num(p.get(key), 1.0)).max(1.0);
    let key = || {
        let k = text(p, "key", "");
        parse_combo(k).map_or_else(|| k.to_owned(), |c| c.canonical())
    };
    match kind {
        "mouse.move" => format!("Move to ({}, {}){}", i("x"), i("y"), travel()),
        "mouse.move_relative" => format!("Move by ({}, {}){}", signed("dx"), signed("dy"), travel()),
        "mouse.click" => {
            let mut out = match Button::read(p) {
                Button::Left => "Left click",
                Button::Right => "Right click",
                Button::Middle => "Middle click",
            }
            .to_owned();
            if count("count") > 1.0 {
                out += &format!(" ×{}", js_number(count("count")));
            }
            if flag(p, "moveFirst") {
                out += &format!(" · at ({}, {})", i("x"), i("y"));
            }
            if n("holdMs") > 0.0 {
                out += &format!(" · hold {}ms", js_number(n("holdMs")));
            }
            out
        }
        "mouse.down" => format!("Hold {} button", Button::read(p).name()),
        "mouse.up" => format!("Release {} button", Button::read(p).name()),
        "mouse.scroll" => {
            let direction = if text(p, "direction", "") == "up" { "up" } else { "down" };
            format!("Scroll {direction} ×{}", js_number(count("amount")))
        }
        "mouse.drag" => {
            format!("Drag {} ({}, {}) → ({}, {}) · {}", Button::read(p).name(), i("x1"), i("y1"), i("x2"), i("y2"), format_ms(n("duration")))
        }
        "key.press" => {
            let hold = js_round(num(p, "holdMs", 0.0));
            let tail = if hold > 0.0 { format!(" · hold {}ms", js_number(hold)) } else { String::new() };
            format!("Press {}{tail}", key())
        }
        "key.down" => format!("Hold {}", key()),
        "key.up" => format!("Release {}", key()),
        "key.type" => {
            let t = text(p, "text", "");
            let interval = js_round(num(p, "intervalMs", 0.0));
            let tail = if interval > 0.0 { format!(" · {}ms/char", js_number(interval)) } else { String::new() };
            if t.is_empty() { "Type text (empty)".into() } else { format!("Type \"{}\"{tail}", truncate(t, 34)) }
        }
        "flow.wait" => {
            let jitter = num(p, "jitterMs", 0.0);
            let tail = if jitter > 0.0 { format!(" ±{}ms", js_number(jitter)) } else { String::new() };
            format!("Wait {}{tail}", format_ms(num(p, "ms", 0.0)))
        }
        "flow.comment" => match text(p, "text", "").trim() {
            "" => "Comment (empty)".into(),
            t => format!("Note: {}", truncate(t, 48)),
        },
        "flow.log" => format!("Log \"{}\"", truncate(text(p, "message", ""), 40)),
        "var.set" => {
            let name = text(p, "name", "");
            format!("{} = {}", if name.is_empty() { "(no variable)" } else { name }, truncate(text(p, "value", ""), 44))
        }
        "system.open" => match truncate(text(p, "target", ""), 44).as_str() {
            "" => "Open (nothing)".into(),
            t => format!("Open {t}"),
        },
        "system.clipboard" => match text(p, "text", "") {
            "" => "Copy to clipboard (empty)".into(),
            t => format!("Copy \"{}\" to clipboard", truncate(t, 36)),
        },
        "task.wait" | "task.stop" | "task.pause" | "task.resume" => {
            let what = match kind {
                "task.wait" => "Wait for",
                "task.stop" => "Stop",
                "task.pause" => "Pause",
                _ => "Resume",
            };
            let limit = js_round(loose_num(p.get("timeoutMs"), 0.0));
            let limit = if kind == "task.wait" && limit > 0.0 { format!(" · at most {}", format_ms(limit)) } else { String::new() };
            match text(p, "task", "").trim() {
                "" => format!("{what} all tasks{limit}"),
                name => format!("{what} \"{}\"{limit}", truncate(name, 40)),
            }
        }
        "system.asset" => "Copy asset to clipboard".into(),
        _ => modules::summary(kind, p).unwrap_or_else(|| def(kind).title.into()),
    }
}
