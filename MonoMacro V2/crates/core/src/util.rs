//! Small helpers. Number and text formatting follows JavaScript, because the
//! editor (TypeScript) shows and edits the same values.

use chrono::{SecondsFormat, Utc};
use serde_json::Value as Json;
use std::borrow::Cow;

pub type Params = serde_json::Map<String, Json>;

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4())
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// `Math.round`: halves go towards positive infinity.
pub fn js_round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `String(n)` for a number.
pub fn js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    ryu_js::Buffer::new().format(n).to_owned()
}

/// `Number(text)`, or `None` when the result is not a finite number.
pub fn parse_js_number(text: &str) -> Option<f64> {
    let t = text.trim();
    let radix = |digits: &str, base: u32| -> Option<f64> {
        if digits.is_empty() {
            return None;
        }
        digits.chars().try_fold(0.0, |acc, c| Some(acc * f64::from(base) + f64::from(c.to_digit(base)?)))
    };
    let n = match t.get(..2) {
        Some("0x" | "0X") => radix(&t[2..], 16)?,
        Some("0b" | "0B") => radix(&t[2..], 2)?,
        Some("0o" | "0O") => radix(&t[2..], 8)?,
        // Rust also accepts words such as "nan" and "infinity".
        _ if t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'.' | b'-' | b'+' | b'e' | b'E')) => t.parse().ok()?,
        _ => return None,
    };
    n.is_finite().then_some(n)
}

/// A JSON number; anything else is `fallback`.
pub fn num(params: &Params, key: &str, fallback: f64) -> f64 {
    params.get(key).and_then(Json::as_f64).filter(|n| n.is_finite()).unwrap_or(fallback)
}

/// Like [`num`], but also accepts numbers written as text.
pub fn loose_num(value: Option<&Json>, fallback: f64) -> f64 {
    match value {
        Some(Json::Number(n)) => n.as_f64().filter(|n| n.is_finite()).unwrap_or(fallback),
        Some(Json::String(s)) if !s.trim().is_empty() => parse_js_number(s).unwrap_or(fallback),
        _ => fallback,
    }
}

pub fn text<'a>(params: &'a Params, key: &str, fallback: &'a str) -> &'a str {
    params.get(key).and_then(Json::as_str).unwrap_or(fallback)
}

/// A list of texts.
pub fn texts<'a>(params: &'a Params, key: &str) -> Vec<&'a str> {
    params.get(key).and_then(Json::as_array).into_iter().flatten().filter_map(Json::as_str).collect()
}

pub fn flag(params: &Params, key: &str) -> bool {
    params.get(key).and_then(Json::as_bool).unwrap_or(false)
}

/// A compact human duration: 450ms, 2.5s, 1m 05s.
pub fn format_ms(ms: f64) -> String {
    let ms = if ms.is_finite() && ms > 0.0 { ms } else { 0.0 };
    if ms < 1000.0 {
        return format!("{}ms", js_number(js_round(ms)));
    }
    if ms < 60_000.0 {
        let s = ms / 1000.0;
        let shown = if s >= 10.0 { js_round(s) } else { js_round(s * 10.0) / 10.0 };
        return format!("{}s", js_number(shown));
    }
    let total = js_round(ms / 1000.0) as u64;
    let (m, s) = (total / 60, total % 60);
    if m >= 60 {
        return format!("{}h {:02}m", m / 60, m % 60);
    }
    format!("{m}m {s:02}s")
}

/// Shortens text to one line of at most `max` characters.
pub fn truncate(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let mut out: String = line.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Hides the secret part of Discord webhook addresses. Applied to everything that is shown or logged.
pub fn mask_webhooks(text: &str) -> Cow<'_, str> {
    const MARK: &str = "/webhooks/";
    if !text.contains(MARK) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(MARK) {
        let (before, after) = rest.split_at(at + MARK.len());
        let id = after.len() - after.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        let secret = after[id..].strip_prefix('/').unwrap_or("");
        let length = secret.find(|c: char| !(c.is_ascii_alphanumeric() || "-_%".contains(c))).unwrap_or(secret.len());
        out += before;
        out += &after[..id];
        rest = &after[id..];
        if length > 0 {
            out += "/•••";
            rest = &secret[length..];
        }
    }
    out += rest;
    Cow::Owned(out)
}

/// Encodes everything but letters, digits and `-_.~`.
pub fn url_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b.into());
        } else {
            out += &format!("%{b:02X}");
        }
    }
    out
}

/// 1234567 → "1,234,567".
pub fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

pub fn take_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_look_like_javascript() {
        assert_eq!(js_number(1.0), "1");
        assert_eq!(js_number(-0.0), "0");
        assert_eq!(js_number(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(js_number(1e21), "1e+21");
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(parse_js_number(" 0x1F "), Some(31.0));
        assert_eq!(parse_js_number("1e3"), Some(1000.0));
        for bad in ["nan", "Infinity", "", "1 2", "0x", "1e999"] {
            assert_eq!(parse_js_number(bad), None, "{bad}");
        }
    }

    #[test]
    fn text_helpers() {
        assert_eq!(format_ms(2500.0), "2.5s");
        assert_eq!(format_ms(65_000.0), "1m 05s");
        assert_eq!(format_ms(3_700_000.0), "1h 01m");
        assert_eq!(truncate("a  b\nc", 10), "a b c");
        assert_eq!(truncate("abcdef", 4), "abc…");
        assert_eq!(thousands(1_234_567), "1,234,567");
        assert_eq!(thousands(12), "12");
    }
}
