//! Conditions of If and Loop steps.

use crate::util::{js_round, num, Params};
use serde_json::Value as Json;

#[derive(Clone, Debug, PartialEq)]
pub enum Condition {
    Expr(String),
    /// Percent.
    Chance(f64),
    Pixel { x: i32, y: i32, color: String, tolerance: f64 },
}

/// "#RGB" / "RRGGBB" etc. → "#rrggbb".
pub fn normalize_hex(input: &str) -> Option<String> {
    let t = input.trim();
    let digits = t.strip_prefix('#').unwrap_or(t);
    if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let lower = digits.to_ascii_lowercase();
    match lower.len() {
        6 => Some(format!("#{lower}")),
        3 => Some(std::iter::once('#').chain(lower.chars().flat_map(|c| [c, c])).collect()),
        _ => None,
    }
}

pub fn parse_hex(input: &str) -> Option<[u8; 3]> {
    let hex = normalize_hex(input)?;
    let part = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([part(1)?, part(3)?, part(5)?])
}

/// How far each of red, green and blue may be off with a tolerance in percent.
pub fn channel_limit(tolerance: f64) -> u8 {
    js_round(tolerance / 100.0 * 255.0) as u8
}

impl Condition {
    pub fn read(params: &Params) -> Condition {
        let empty = Params::new();
        let raw = params.get("condition").and_then(Json::as_object).unwrap_or(&empty);
        match raw.get("type").and_then(Json::as_str) {
            Some("expr") => Condition::Expr(crate::util::text(raw, "expression", "").into()),
            Some("chance") => Condition::Chance(js_round(num(raw, "chance", 50.0)).clamp(0.0, 100.0)),
            _ => Condition::Pixel {
                x: js_round(num(raw, "x", 0.0)) as i32,
                y: js_round(num(raw, "y", 0.0)) as i32,
                color: raw.get("color").and_then(Json::as_str).and_then(normalize_hex).unwrap_or_else(|| "#ffffff".into()),
                tolerance: js_round(num(raw, "tolerance", 10.0)).clamp(0.0, 100.0),
            },
        }
    }
}
