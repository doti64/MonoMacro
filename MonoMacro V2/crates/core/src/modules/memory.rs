//! The steps of the optional memory module: their parameters, checks and
//! executable form. They only describe what to read; there is no step that
//! writes. `crates/memory` carries them out after checking the permissions of
//! the user. The editor's descriptions are in `src/core/actions/memory.ts`.

use super::{ERROR_TO, ON_ERROR, PATIENCE, RESULT};
use crate::actions::{action, field, int, ActionDef, Field, FieldKind};
use crate::util::{js_round, num, text, truncate, Params};
use serde_json::{json, Value as Json};
use std::time::Duration;

/// Most bytes that one step reads.
pub const MAX_LENGTH: usize = 4096;
/// Windows keeps the first 64 KB of every process empty, so that null pointers are noticed.
pub const MIN_ADDRESS: u64 = 0x1_0000;
/// End of the part that belongs to the program and not to Windows.
pub const MAX_ADDRESS: u64 = 0x7FFF_FFFF_FFFF;

const TYPES: &[&str] = &[
    "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float", "double", "boolean", "pointer", "text", "text16", "bytes",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DataType {
    /// Whole number with this many bytes.
    Int { bytes: usize, signed: bool },
    Float,
    Double,
    /// One byte.
    Boolean,
    /// As large as the addresses of the process.
    Pointer,
    /// UTF-8 up to a zero, at most this many bytes.
    Text(usize),
    /// UTF-16 up to a zero, at most this many bytes.
    Text16(usize),
    Bytes(usize),
}

impl DataType {
    fn read(p: &Params) -> DataType {
        let length = js_round(num(p, "length", 64.0)).clamp(1.0, MAX_LENGTH as f64) as usize;
        let int = |bytes, signed| DataType::Int { bytes, signed };
        match text(p, "dataType", "") {
            "int8" => int(1, true),
            "uint8" => int(1, false),
            "int16" => int(2, true),
            "uint16" => int(2, false),
            "uint32" => int(4, false),
            "int64" => int(8, true),
            "uint64" => int(8, false),
            "float" => DataType::Float,
            "double" => DataType::Double,
            "boolean" => DataType::Boolean,
            "pointer" => DataType::Pointer,
            "text" => DataType::Text(length),
            "text16" => DataType::Text16(length),
            "bytes" => DataType::Bytes(length),
            _ => int(4, true),
        }
    }

    /// As in the step.
    pub fn name(self) -> &'static str {
        match self {
            DataType::Int { bytes, signed } => match (bytes, signed) {
                (1, true) => "int8",
                (1, false) => "uint8",
                (2, true) => "int16",
                (2, false) => "uint16",
                (4, false) => "uint32",
                (8, true) => "int64",
                (8, false) => "uint64",
                _ => "int32",
            },
            DataType::Float => "float",
            DataType::Double => "double",
            DataType::Boolean => "boolean",
            DataType::Pointer => "pointer",
            DataType::Text(_) => "text",
            DataType::Text16(_) => "text16",
            DataType::Bytes(_) => "bytes",
        }
    }

    pub fn is_number(self) -> bool {
        matches!(self, DataType::Int { .. } | DataType::Float | DataType::Double)
    }
}

/// `0x7FF612345678`, or `game.exe+0x1A2B` for a place in a program file, which
/// stays the same although Windows loads the file somewhere else every time.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Address {
    /// Name of the .exe or .dll that `offset` counts from.
    pub module: Option<String>,
    pub offset: u64,
}

impl Address {
    pub fn parse(source: &str) -> Result<Address, String> {
        const FORM: &str = "Enter an address such as 0x7FF612345678 or game.exe+0x1A2B.";
        let source = source.trim();
        // The name itself can contain a plus.
        let (module, number) = match source.rsplit_once('+') {
            Some((module, number)) => (Some(module.trim()), number.trim()),
            None => (None, source),
        };
        if module.is_some_and(|m| m.is_empty() || m.chars().count() > 260 || m.chars().any(|c| c < ' ' || "\\/:*?\"<>|".contains(c))) {
            return Err(FORM.into());
        }
        let (digits, radix, longest) = match number.get(..2) {
            Some("0x" | "0X") => (&number[2..], 16, 16),
            _ => (number, 10, 20),
        };
        // Rust also accepts a sign.
        if digits.is_empty() || digits.len() > longest || !digits.chars().all(|c| c.is_digit(radix)) {
            return Err(FORM.into());
        }
        let lowest = if module.is_some() { 0 } else { MIN_ADDRESS };
        match u64::from_str_radix(digits, radix) {
            Ok(offset) if (lowest..=MAX_ADDRESS).contains(&offset) => Ok(Address { module: module.map(str::to_owned), offset }),
            _ => Err("The address is outside the memory of a program.".into()),
        }
    }
}

/// Which one, if the application runs several times.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Instance {
    /// Fails if there are several.
    Only,
    Newest,
    Oldest,
}

/// Which changes a monitor reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum When {
    Changes,
    Increases,
    Decreases,
}

/// `process` and `monitor` are the names that the macro gives them.
#[derive(Clone, Debug, PartialEq)]
pub enum Memory {
    /// `app` is a file name. The user approves the full path in the settings.
    Select { process: String, app: String, instance: Instance },
    Read { process: String, address: Address, kind: DataType },
    Monitor { monitor: String, process: String, address: Address, kind: DataType, when: When, every: Duration },
    Wait { monitor: String, patience: Option<Duration> },
    /// `None` stops all monitors.
    Stop { monitor: Option<String> },
}

const PROCESS: Field = field("process", "Process name", FieldKind::Text);
const MONITOR: Field = field("monitor", "Monitor name", FieldKind::Text);
const ADDRESS: Field = field("address", "Address", FieldKind::Text);
const DATA_TYPE: Field = field("dataType", "Data type", FieldKind::Select(TYPES));
const LENGTH: Field = int("length", "Most bytes", 1.0, MAX_LENGTH as f64);
const VALUE: Field = field("value", "Store value in", FieldKind::Output);
const CHANGED: Field = field("changed", "Store whether it changed in", FieldKind::Output);
const PREVIOUS: Field = field("previous", "Store previous value in", FieldKind::Output);
const DIFFERENCE: Field = field("difference", "Store difference in", FieldKind::Output);

pub(crate) static ACTIONS: &[ActionDef] = &[
    action(
        "memory.select",
        "Select process",
        &[
            field("app", "Application", FieldKind::App),
            PROCESS,
            field("instance", "If it runs several times", FieldKind::Select(&["only", "newest", "oldest"])),
            field("pid", "Store process ID in", FieldKind::Output),
            RESULT,
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("memory.read", "Read memory value", &[PROCESS, ADDRESS, DATA_TYPE, LENGTH, VALUE, CHANGED, PREVIOUS, DIFFERENCE, RESULT, ON_ERROR, ERROR_TO]),
    action(
        "memory.monitor",
        "Start memory monitor",
        &[
            MONITOR,
            PROCESS,
            ADDRESS,
            DATA_TYPE,
            LENGTH,
            field("when", "Report when it", FieldKind::Select(&["changes", "increases", "decreases"])),
            int("everyMs", "Check every", 10.0, 60_000.0),
            ON_ERROR,
            ERROR_TO,
        ],
    ),
    action("memory.wait", "Wait for memory change", &[MONITOR, PATIENCE, CHANGED, VALUE, PREVIOUS, DIFFERENCE, RESULT, ON_ERROR, ERROR_TO]),
    action("memory.stop", "Stop memory monitor", &[MONITOR, ON_ERROR, ERROR_TO]),
];

pub(super) fn defaults(kind: &str) -> Option<Json> {
    Some(match kind {
        "memory.select" => json!({ "app": "", "process": "main", "instance": "only", "pid": "", "result": "" }),
        "memory.read" => json!({
            "process": "main", "address": "", "dataType": "int32", "length": 64, "value": "", "changed": "", "previous": "", "difference": "", "result": ""
        }),
        "memory.monitor" => json!({ "monitor": "main", "process": "main", "address": "", "dataType": "int32", "length": 64, "when": "changes", "everyMs": 100 }),
        "memory.wait" => json!({ "monitor": "main", "timeoutMs": 0, "changed": "", "value": "", "previous": "", "difference": "", "result": "" }),
        "memory.stop" => json!({ "monitor": "" }),
        _ => return None,
    })
}

/// `None` if there is no such step.
pub(super) fn build(kind: &str, p: &Params) -> Option<Result<Memory, String>> {
    let need = |key: &str, message: &str| match text(p, key, "").trim() {
        "" => Err(message.to_owned()),
        t => Ok(t.to_owned()),
    };
    let process = || need("process", "Enter a process name.");
    let monitor = || need("monitor", "Enter a monitor name.");
    let millis = |key: &str, fallback: f64, min: f64, max: f64| Duration::from_millis(js_round(num(p, key, fallback)).clamp(min, max) as u64);
    let step = || {
        Ok(match kind {
            "memory.select" => Memory::Select {
                app: need("app", "Choose an application.")?,
                process: process()?,
                instance: match text(p, "instance", "") {
                    "newest" => Instance::Newest,
                    "oldest" => Instance::Oldest,
                    _ => Instance::Only,
                },
            },
            "memory.read" => Memory::Read { process: process()?, address: Address::parse(text(p, "address", ""))?, kind: DataType::read(p) },
            "memory.monitor" => {
                let (monitor, process, address, kind) = (monitor()?, process()?, Address::parse(text(p, "address", ""))?, DataType::read(p));
                let when = match text(p, "when", "") {
                    "increases" => When::Increases,
                    "decreases" => When::Decreases,
                    _ => When::Changes,
                };
                if when != When::Changes && !kind.is_number() {
                    return Err("Only numbers can increase or decrease.".into());
                }
                Memory::Monitor { monitor, process, address, kind, when, every: millis("everyMs", 100.0, 10.0, 60_000.0) }
            }
            "memory.wait" => Memory::Wait { monitor: monitor()?, patience: Some(millis("timeoutMs", 0.0, 0.0, 86_400_000.0)).filter(|t| !t.is_zero()) },
            _ => Memory::Stop { monitor: monitor().ok() },
        })
    };
    ACTIONS.iter().any(|a| a.kind == kind).then(step)
}

pub(super) fn summary(kind: &str, p: &Params) -> Option<String> {
    let show = |key: &str, nothing: &str| match text(p, key, "").trim() {
        "" => nothing.to_owned(),
        t => truncate(t, 44),
    };
    let place = || format!("{} at {}", text(p, "dataType", ""), show("address", "(no address)"));
    Some(match kind {
        "memory.select" => format!("Select {}", show("app", "(no application)")),
        "memory.read" => format!("Read {}", place()),
        "memory.monitor" => format!("Monitor {}", place()),
        "memory.wait" => format!("Wait for change on \"{}\"", show("monitor", "")),
        "memory.stop" => match show("monitor", "").as_str() {
            "" => "Stop all memory monitors".into(),
            name => format!("Stop memory monitor \"{name}\""),
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let at = |module: Option<&str>, offset| Ok(Address { module: module.map(Into::into), offset });
        assert_eq!(Address::parse(" 0x7FF612345678 "), at(None, 0x7FF6_1234_5678));
        assert_eq!(Address::parse("65536"), at(None, MIN_ADDRESS));
        assert_eq!(Address::parse("game.exe+0"), at(Some("game.exe"), 0));
        assert_eq!(Address::parse("notepad++.exe + 0X1a"), at(Some("notepad++.exe"), 0x1a));
        for bad in ["", "0x", "x", "7FF6", "-1", "+5", "game.exe", "game.exe+", "game.exe+-1", "a\\b.dll+1", "0x1_0000", "1e9", "é", "0é", "0x00000000000000001"] {
            assert!(Address::parse(bad).unwrap_err().starts_with("Enter an address"), "{bad}");
        }
        for outside in ["0", "0xFFFF", "0x800000000000", "0xFFFFFFFFFFFFFFFF", "99999999999999999999", "game.exe+0x800000000000"] {
            assert!(Address::parse(outside).unwrap_err().contains("outside"), "{outside}");
        }
    }
}
