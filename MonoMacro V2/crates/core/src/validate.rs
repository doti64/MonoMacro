//! Checks whether a macro can run. The editor shows the same problems (and
//! additional warnings) while editing, see `src/core/validate.ts`.

use crate::actions::{self, FieldKind, Role};
use crate::expr::{expression_error, ValueType};
use crate::model::{Action, Body, Macro, ScriptInfo};
use crate::tags;
use serde_json::Value as Json;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq)]
pub struct Issue {
    pub node_id: Option<String>,
    pub message: String,
}

/// Problems that keep a macro from running. Scripts that are never called do not count.
pub fn errors(mac: &Macro) -> Vec<Issue> {
    let used = reachable(mac);
    let mut out = Vec::new();
    for (i, (info, body)) in mac.all_scripts().enumerate() {
        if !used.contains(info.id.as_str()) {
            continue;
        }
        let entry = i == 0;
        if entry && body.actions.is_empty() {
            out.push(Issue { node_id: None, message: "The macro has no actions yet. Add an action from the library.".into() });
        }
        let start = out.len();
        check_body(mac, info, body, &mut out);
        if !entry {
            for issue in &mut out[start..] {
                issue.message = format!("{}: {}", info.name, issue.message);
            }
        }
    }
    out
}

fn calls(body: &Body) -> impl Iterator<Item = &str> {
    body.actions.iter().filter(|a| a.enabled && a.is_call()).map(Action::call_target)
}

/// The main script and everything it can call.
fn reachable(mac: &Macro) -> HashSet<&str> {
    let mut seen = HashSet::new();
    let mut stack = vec![mac.entry.id.as_str()];
    while let Some(id) = stack.pop() {
        let Some((info, body)) = mac.script(id) else { continue };
        if seen.insert(info.id.as_str()) {
            stack.extend(calls(body));
        }
    }
    seen
}

/// Calls that wait for the script they call. A task begins anew, so it cannot recurse.
fn waiting_calls(body: &Body) -> impl Iterator<Item = &str> {
    body.actions.iter().filter(|a| a.enabled && a.is_call() && !a.starts_task()).map(Action::call_target)
}

/// Script names from `from` back to `to` when calling `from` leads there.
fn call_path(mac: &Macro, from: &str, to: &str) -> Option<Vec<String>> {
    let mut seen = HashSet::new();
    // Depth-first; each entry is (script, calls still to follow).
    let (info, body) = mac.script(from)?;
    let mut path = vec![(info, waiting_calls(body).collect::<Vec<_>>().into_iter())];
    seen.insert(info.id.as_str());
    loop {
        let (info, pending) = path.last_mut()?;
        if info.id == to {
            return Some(path.iter().map(|(info, _)| info.name.clone()).collect());
        }
        match pending.next() {
            None => {
                path.pop();
            }
            Some(id) => {
                if let Some((info, body)) = mac.script(id) {
                    if seen.insert(info.id.as_str()) || info.id == to {
                        path.push((info, waiting_calls(body).collect::<Vec<_>>().into_iter()));
                    }
                }
            }
        }
    }
}

fn check_body(mac: &Macro, info: &ScriptInfo, body: &Body, out: &mut Vec<Issue>) {
    let names: HashSet<&str> =
        [&info.inputs, &info.outputs, &info.variables, &mac.variables].into_iter().flatten().map(|v| v.name.as_str()).collect();
    // Own variables hide shared ones of the same name.
    let own = || [&info.inputs, &info.outputs, &info.variables].into_iter().flatten();
    let shared = mac.variables.iter().filter(|v| !own().any(|o| o.name == v.name));
    let images: HashSet<&str> = own().chain(shared).filter(|v| v.kind == ValueType::Image).map(|v| v.name.as_str()).collect();
    let mut by_id: HashMap<&str, &Action> = HashMap::new();
    for a in &body.actions {
        if by_id.insert(&a.id, a).is_some() {
            out.push(Issue { node_id: Some(a.id.clone()), message: "Duplicate action identifier.".into() });
        }
        if let Some(problem) = check_action(mac, info, a, &names, &images) {
            out.push(Issue { node_id: Some(a.id.clone()), message: format!("{}: {problem}", actions::def(&a.kind).title) });
        }
    }

    let (mut bad, mut duplicates) = (0, 0);
    let mut incoming = HashSet::new();
    let mut outgoing = HashSet::new();
    for c in &body.connections {
        let ok = by_id.contains_key(c.to.as_str()) && by_id.get(c.from.as_str()).is_some_and(|a| actions::def(&a.kind).has_output(&c.from_port));
        if !ok {
            bad += 1;
            continue;
        }
        duplicates += usize::from(!incoming.insert(&c.to)) + usize::from(!outgoing.insert((&c.from, &c.from_port)));
    }
    if bad > 0 {
        out.push(Issue { node_id: None, message: format!("{bad} connection(s) reference missing actions or ports.") });
    }
    if duplicates > 0 {
        out.push(Issue { node_id: None, message: format!("{duplicates} conflicting connection(s) — each port can connect to one action only.") });
    }
}

fn check_action(mac: &Macro, info: &ScriptInfo, a: &Action, names: &HashSet<&str>, images: &HashSet<&str>) -> Option<String> {
    let Some(def) = actions::find(&a.kind) else {
        return Some(format!("Unknown action type \"{}\". It may come from a newer MonoMacro version.", a.kind));
    };
    if !a.enabled {
        return None;
    }
    // Computed parameters are checked again with their real values when the step runs.
    let tagged = || a.tag_texts(def).any(|(_, text)| tags::has_tags(text, |name| names.contains(name)));
    if a.bindings.is_none() && !tagged() {
        if let Some(problem) = actions::validate(&a.kind, &a.params) {
            return Some(problem);
        }
    }
    for (key, source) in a.bindings() {
        if let (Some(field), Some(problem)) = (def.field(key), expression_error(source, names)) {
            return Some(format!("{}: {problem}", field.label));
        }
    }
    let text = |v: Option<&Json>| v.and_then(Json::as_str).unwrap_or("").to_owned();
    for field in def.fields {
        let value = a.params.get(field.key);
        let problem = match field.kind {
            FieldKind::Expression => expression_error(&text(value), names),
            FieldKind::Variable if !names.contains(text(value).as_str()) => {
                return Some(format!("Variable \"{}\" does not exist here.", text(value)));
            }
            FieldKind::Output if field.key == "errorTo" && text(a.params.get("onError")) != "continue" => None,
            FieldKind::Output | FieldKind::ImageOutput if !text(value).is_empty() => {
                let (name, wants_image) = (text(value), matches!(field.kind, FieldKind::ImageOutput));
                match (names.contains(name.as_str()), images.contains(name.as_str())) {
                    (false, _) => return Some(format!("Variable \"{name}\" does not exist here.")),
                    (_, true) if !wants_image => return Some(format!("Variable \"{name}\" is for images. Choose another one.")),
                    (_, false) if wants_image => return Some(format!("Variable \"{name}\" is not an image variable.")),
                    _ => None,
                }
            }
            FieldKind::Images(_) => {
                for name in crate::util::texts(&a.params, field.key) {
                    if !names.contains(name) {
                        return Some(format!("Variable \"{name}\" does not exist here."));
                    }
                    if !images.contains(name) {
                        return Some(format!("Variable \"{name}\" is not an image variable."));
                    }
                }
                None
            }
            // Loops only use their condition in "while" mode.
            FieldKind::Condition if def.role == Role::If || text(a.params.get("mode")) == "while" => value
                .filter(|v| v.get("type").and_then(Json::as_str) == Some("expr"))
                .and_then(|v| expression_error(&text(v.get("expression")), names)),
            FieldKind::Asset if !text(value).is_empty() && !mac.assets.iter().any(|x| x.id == text(value)) => {
                return Some("The asset no longer exists.".into());
            }
            FieldKind::Task => {
                let name = text(value).trim().to_lowercase();
                let mut steps = mac.all_scripts().flat_map(|(_, body)| &body.actions).filter(|a| a.enabled);
                if !name.is_empty() && !steps.any(|a| mac.task_name(a).is_some_and(|n| n.trim().to_lowercase() == name)) {
                    return Some(format!("No step starts a task named \"{}\".", text(value).trim()));
                }
                None
            }
            _ => None,
        };
        if let Some(problem) = problem {
            return Some(format!("{}: {problem}", field.label));
        }
    }
    if def.role != Role::Call {
        return None;
    }

    let Some((target, _)) = mac.script(a.call_target()) else {
        let missing = "The called script or operation does not exist in this macro.";
        return Some(if a.call_target().is_empty() { "Choose what to run." } else { missing }.into());
    };
    let task = a.starts_task();
    if let Some(path) = (!task).then(|| call_path(mac, &target.id, &info.id)).flatten() {
        return Some(format!("Recursive call: {} → {}.", info.name, path.join(" → ")));
    }
    let own = || [&info.inputs, &info.outputs, &info.variables].into_iter().flatten();
    for input in &target.inputs {
        if let Some(problem) = a.call_entry("args", &input.id).and_then(|src| expression_error(src, names)) {
            return Some(format!("Input {}: {problem}", input.name));
        }
    }
    for output in &target.outputs {
        if let Some(name) = a.call_entry("results", &output.id).filter(|n| !names.contains(n)) {
            return Some(format!("Output {}: variable \"{name}\" does not exist here.", output.name));
        }
        // The variables of this script may be gone when the task ends.
        if let Some(name) = a.call_entry("results", &output.id).filter(|n| task && (own().any(|v| v.name == *n) || !mac.variables.iter().any(|v| v.name == *n))) {
            return Some(format!("Output {}: a task can only store its results in shared variables, and \"{name}\" is a local one.", output.name));
        }
    }
    None
}
