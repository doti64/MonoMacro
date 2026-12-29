//! Key names, combos and Windows virtual-key codes. The editor has the same
//! table in `src/core/keys.ts`.

use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key {
    pub vk: u16,
    pub extended: bool,
}

#[derive(Clone, Debug)]
pub struct KeyDef {
    pub name: String,
    pub key: Key,
    /// Position in the canonical modifier order.
    pub modifier: Option<u8>,
}

const NAMED: &[(&str, u16, bool)] = &[
    ("Backspace", 0x08, false),
    ("Tab", 0x09, false),
    ("Enter", 0x0d, false),
    ("Pause", 0x13, false),
    ("CapsLock", 0x14, false),
    ("Esc", 0x1b, false),
    ("Space", 0x20, false),
    ("PageUp", 0x21, true),
    ("PageDown", 0x22, true),
    ("End", 0x23, true),
    ("Home", 0x24, true),
    ("Left", 0x25, true),
    ("Up", 0x26, true),
    ("Right", 0x27, true),
    ("Down", 0x28, true),
    ("PrintScreen", 0x2c, true),
    ("Insert", 0x2d, true),
    ("Delete", 0x2e, true),
    ("Win", 0x5b, true),
    ("NumLock", 0x90, true),
    ("ScrollLock", 0x91, false),
    ("Shift", 0x10, false),
    ("Ctrl", 0x11, false),
    ("Alt", 0x12, false),
    ("NumpadMultiply", 0x6a, false),
    ("NumpadAdd", 0x6b, false),
    ("NumpadSubtract", 0x6d, false),
    ("NumpadDecimal", 0x6e, false),
    ("NumpadDivide", 0x6f, true),
];

const ALIASES: &[(&str, &str)] = &[
    ("escape", "esc"),
    ("return", "enter"),
    ("control", "ctrl"),
    ("ctl", "ctrl"),
    ("lctrl", "ctrl"),
    ("rctrl", "ctrl"),
    ("lshift", "shift"),
    ("rshift", "shift"),
    ("lalt", "alt"),
    ("ralt", "alt"),
    ("altgr", "alt"),
    ("windows", "win"),
    ("meta", "win"),
    ("super", "win"),
    ("cmd", "win"),
    ("del", "delete"),
    ("ins", "insert"),
    ("arrowup", "up"),
    ("arrowdown", "down"),
    ("arrowleft", "left"),
    ("arrowright", "right"),
    ("uparrow", "up"),
    ("downarrow", "down"),
    ("leftarrow", "left"),
    ("rightarrow", "right"),
    ("pgup", "pageup"),
    ("pgdn", "pagedown"),
    ("spacebar", "space"),
    ("print", "printscreen"),
    ("prtsc", "printscreen"),
    ("pausebreak", "pause"),
];

pub const MODIFIERS: [&str; 4] = ["Ctrl", "Shift", "Alt", "Win"];

pub static KEYS: LazyLock<Vec<KeyDef>> = LazyLock::new(|| {
    let mut keys = Vec::new();
    let mut add = |name: String, vk: u16, extended: bool| {
        let modifier = MODIFIERS.iter().position(|m| *m == name).map(|i| i as u8);
        keys.push(KeyDef { name, key: Key { vk, extended }, modifier });
    };
    for c in ('A'..='Z').chain('0'..='9') {
        add(c.to_string(), c as u16, false);
    }
    for i in 1..=24 {
        add(format!("F{i}"), 0x6f + i, false);
    }
    for i in 0..=9 {
        add(format!("Numpad{i}"), 0x60 + i, false);
    }
    for (name, vk, extended) in NAMED {
        add((*name).into(), *vk, *extended);
    }
    keys
});

static BY_NAME: LazyLock<HashMap<String, usize>> =
    LazyLock::new(|| KEYS.iter().enumerate().map(|(i, k)| (k.name.to_lowercase(), i)).collect());

fn lookup(input: &str) -> Option<&'static KeyDef> {
    let lower = input.trim().to_lowercase();
    let name = ALIASES.iter().find(|(a, _)| *a == lower).map_or(lower.as_str(), |(_, n)| n);
    BY_NAME.get(name).map(|i| &KEYS[*i])
}

pub struct Combo {
    /// Press order: modifiers, then the main key.
    pub sequence: Vec<&'static KeyDef>,
}

impl Combo {
    pub fn canonical(&self) -> String {
        self.sequence.iter().map(|k| k.name.as_str()).collect::<Vec<_>>().join("+")
    }

    pub fn main(&self) -> &'static KeyDef {
        self.sequence[self.sequence.len() - 1]
    }

    pub fn keys(&self) -> Vec<Key> {
        self.sequence.iter().map(|k| k.key).collect()
    }
}

/// Parses "Ctrl+Shift+A", "Space", "F5" etc.
pub fn parse_combo(input: &str) -> Option<Combo> {
    let mut defs: Vec<&'static KeyDef> = Vec::new();
    for part in input.split('+').map(str::trim).filter(|p| !p.is_empty()) {
        let def = lookup(part)?;
        if !defs.iter().any(|d| d.name == def.name) {
            defs.push(def);
        }
    }
    let main = defs.pop()?;
    if defs.iter().any(|d| d.modifier.is_none()) {
        return None;
    }
    defs.sort_by_key(|d| d.modifier);
    defs.push(main);
    Some(Combo { sequence: defs })
}

/// Maps left / right variants (as reported by low-level hooks) to the generic key.
pub fn normalize_vk(vk: u16) -> u16 {
    match vk {
        0xa0 | 0xa1 => 0x10,
        0xa2 | 0xa3 => 0x11,
        0xa4 | 0xa5 => 0x12,
        0x5c => 0x5b,
        vk => vk,
    }
}

pub fn vk_name(vk: u16) -> Option<&'static str> {
    let vk = normalize_vk(vk);
    KEYS.iter().find(|k| k.key.vk == vk).map(|k| k.name.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combos() {
        let canon = |s: &str| parse_combo(s).map(|c| c.canonical());
        assert_eq!(canon("shift + control+a").as_deref(), Some("Ctrl+Shift+A"));
        assert_eq!(canon("Ctrl").as_deref(), Some("Ctrl"));
        assert_eq!(canon("pgdn").as_deref(), Some("PageDown"));
        assert_eq!(canon("A+B"), None);
        assert_eq!(canon(""), None);
        assert_eq!(canon("Bogus"), None);
    }

    #[test]
    fn left_and_right_modifiers() {
        for (vk, name) in [(0xa0, "Shift"), (0xa1, "Shift"), (0xa2, "Ctrl"), (0xa3, "Ctrl"), (0xa4, "Alt"), (0xa5, "Alt"), (0x5c, "Win")] {
            assert_eq!(vk_name(vk), Some(name));
        }
    }
}
