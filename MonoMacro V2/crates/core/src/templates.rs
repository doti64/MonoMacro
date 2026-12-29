//! Ready-made macros for "New macro" and the first start.

use crate::io;
use crate::model::{Body, Macro};
use crate::util::{new_id, now_iso};
use serde::Deserialize;
use std::collections::HashMap;

const TEMPLATES: [(&str, &str); 3] = [
    ("autoclicker", include_str!("../templates/autoclicker.json")),
    ("lootgrabber", include_str!("../templates/lootgrabber.json")),
    ("afk", include_str!("../templates/afk.json")),
];

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewMacro {
    pub name: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub icon_color: Option<String>,
    pub tags: Option<Vec<String>>,
    pub folder_id: Option<String>,
    pub favorite: Option<bool>,
    pub template: Option<String>,
}

/// Creates a macro; an unknown template gives an empty one.
pub fn create(input: NewMacro) -> Macro {
    let template = TEMPLATES.iter().find(|(id, _)| Some(*id) == input.template.as_deref());
    let raw = template.map_or_else(|| serde_json::json!({ "actions": [] }), |(_, text)| serde_json::from_str(text).unwrap_or_default());
    // The templates are part of the program and covered by tests.
    let mut mac = io::sanitize(&raw, None).map(|p| p.mac).unwrap_or_default();
    fresh_ids(&mut mac.body);
    let given = |text: Option<String>, fallback: &str| {
        text.map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()).unwrap_or_else(|| fallback.to_owned())
    };
    mac.id = new_id("m");
    mac.name = given(input.name, "Untitled macro");
    mac.description = input.description.unwrap_or_default();
    mac.icon = given(input.icon, &mac.icon);
    mac.icon_color = given(input.icon_color, &mac.icon_color);
    mac.tags = input.tags.unwrap_or_default().iter().map(|t| io::normalize_tag(t)).filter(|t| !t.is_empty()).collect();
    mac.folder_id = input.folder_id;
    mac.favorite = input.favorite.unwrap_or(false);
    mac.created_at = now_iso();
    mac.updated_at = mac.created_at.clone();
    mac
}

fn fresh_ids(body: &mut Body) {
    let ids: HashMap<String, String> = body.actions.iter().map(|a| (a.id.clone(), new_id("a"))).collect();
    for a in &mut body.actions {
        a.id = ids[&a.id].clone();
    }
    for c in &mut body.connections {
        c.from = ids[&c.from].clone();
        c.to = ids[&c.to].clone();
        c.id = format!("{}:{}", c.from, c.from_port);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn templates_are_valid() {
        for (id, text) in TEMPLATES {
            let parsed = io::sanitize(&serde_json::from_str(text).unwrap(), None).unwrap();
            assert_eq!(parsed.warnings, Vec::<String>::new(), "{id}");
            let mac = create(NewMacro { template: Some(id.into()), ..Default::default() });
            assert!(!mac.body.actions.is_empty() && !mac.body.connections.is_empty(), "{id}");
            assert_eq!(crate::validate::errors(&mac), vec![], "{id}");
        }
    }
}
