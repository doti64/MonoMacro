//! Persisted macro model. Field names and order match the editor's TypeScript
//! types (`src/core/types.ts`).

use crate::actions::{ActionDef, Field, FieldKind};
use crate::expr::{Value, ValueType};
use crate::util::Params;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub const APP_NAME: &str = "MonoMacro";
pub const FILE_FORMAT: &str = "monomacro";
/// Newest format this version reads. Version 1 is still written for macros that need nothing newer.
pub const FILE_VERSION: u64 = 2;
pub const DEFAULT_ENTRY_ID: &str = "main";

/// Writes whole numbers without a decimal point.
pub fn ser_num<S: Serializer>(n: &f64, s: S) -> Result<S::Ok, S::Error> {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        s.serialize_i64(*n as i64)
    } else {
        s.serialize_f64(*n)
    }
}

/// `null` (how JSON writes NaN) becomes 0.
fn de_num<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(d)?.unwrap_or(0.0))
}

macro_rules! model {
    ($(#[$meta:meta])* $name:ident { $($(#[$fmeta:meta])* $field:ident: $ty:ty,)* }) => {
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name { $($(#[$fmeta])* pub $field: $ty,)* }
    };
}

model!(Vec2 {
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    x: f64,
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    y: f64,
});

fn yes() -> bool {
    true
}

model!(Action {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    params: Params,
    #[serde(default = "yes")]
    enabled: bool,
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    order: f64,
    pos: Vec2,
    #[serde(skip_serializing_if = "Option::is_none")]
    collapsed: Option<bool>,
    group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    /// Parameters computed at runtime: parameter key → expression.
    #[serde(skip_serializing_if = "Option::is_none")]
    bindings: Option<Params>,
});

impl Action {
    /// Texts that can contain tags: all that are not calculated already, except for names of keys.
    pub fn tag_texts<'a>(&'a self, def: &'static ActionDef) -> impl Iterator<Item = (&'static Field, &'a str)> {
        let fields = def.fields.iter().filter(|f| matches!(f.kind, FieldKind::Text) && f.key != "key" && self.kind != "flow.comment");
        fields.filter(|f| !self.bindings().any(|(key, _)| key == f.key)).filter_map(|f| Some((f, self.params.get(f.key)?.as_str()?)))
    }

    pub fn bindings(&self) -> impl Iterator<Item = (&str, &str)> {
        self.bindings.iter().flatten().filter_map(|(k, v)| Some((k.as_str(), v.as_str()?)))
    }

    /// `args` or `results` of a call, without empty entries.
    pub fn call_entry(&self, map: &str, id: &str) -> Option<&str> {
        self.params.get(map)?.get(id)?.as_str().filter(|s| !s.trim().is_empty())
    }

    pub fn call_target(&self) -> &str {
        crate::util::text(&self.params, "target", "")
    }

    /// Whether a call starts a task instead of waiting for the result.
    pub fn starts_task(&self) -> bool {
        self.is_call() && crate::util::flag(&self.params, "task")
    }

    pub fn is_call(&self) -> bool {
        self.kind == "script.call" || self.kind == "custom.run"
    }
}

model!(Connection { id: String, from: String, from_port: String, to: String, });

model!(Group {
    id: String,
    title: String,
    color: String,
    collapsed_simple: bool,
    collapsed_advanced: bool,
});

model!(Settings {
    /// 1 = run once, 0 = repeat until stopped.
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    repeat: f64,
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    repeat_delay_ms: f64,
});

model!(AdvancedView {
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    pan_x: f64,
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    pan_y: f64,
    #[serde(serialize_with = "ser_num", deserialize_with = "de_num")]
    zoom: f64,
});

model!(View { advanced: AdvancedView, });

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Success,
    Error,
    Stopped,
}

model!(Stats { runs: u64, last_run_at: Option<String>, last_run_status: Option<RunStatus>, });

model!(Variable {
    id: String,
    name: String,
    #[serde(rename = "type")]
    kind: ValueType,
    value: Value,
});

model!(ScriptInfo {
    id: String,
    name: String,
    description: String,
    inputs: Vec<Variable>,
    outputs: Vec<Variable>,
    variables: Vec<Variable>,
});

model!(Body {
    actions: Vec<Action>,
    connections: Vec<Connection>,
    groups: Vec<Group>,
    view: View,
});

model!(Script {
    #[serde(flatten)]
    info: ScriptInfo,
    #[serde(flatten)]
    body: Body,
    /// For custom operations: the script that defines them. Only for organisation, all scripts can use them.
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    /// Other tasks cannot use mouse and keyboard while this runs.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    keep_input: bool,
});

model!(Asset {
    id: String,
    name: String,
    mime: String,
    size: u64,
    /// Content, base64 encoded.
    data: String,
});

model!(Macro {
    id: String,
    name: String,
    description: String,
    icon: String,
    icon_color: String,
    tags: Vec<String>,
    folder_id: Option<String>,
    favorite: bool,
    created_at: String,
    updated_at: String,
    settings: Settings,
    /// Identity and variables of the main script. Its steps are the macro's own `body`.
    entry: ScriptInfo,
    scripts: Vec<Script>,
    operations: Vec<Script>,
    /// Shared variables, visible in every script.
    variables: Vec<Variable>,
    assets: Vec<Asset>,
    #[serde(flatten)]
    body: Body,
    stats: Stats,
});

impl Macro {
    /// Name of the task that a call starts: its own or that of the script.
    pub fn task_name<'a>(&'a self, call: &'a Action) -> Option<&'a str> {
        if !call.starts_task() {
            return None;
        }
        match crate::util::text(&call.params, "taskName", "").trim() {
            "" => self.script(call.call_target()).map(|(info, _)| info.name.as_str()),
            name => Some(name),
        }
    }

    /// Main script first, then scripts, then custom operations.
    pub fn all_scripts(&self) -> impl Iterator<Item = (&ScriptInfo, &Body)> {
        std::iter::once((&self.entry, &self.body)).chain(self.scripts.iter().chain(&self.operations).map(|s| (&s.info, &s.body)))
    }

    pub fn script(&self, id: &str) -> Option<(&ScriptInfo, &Body)> {
        self.all_scripts().find(|(info, _)| info.id == id)
    }
}

model!(Folder { id: String, name: String, created_at: String, });
