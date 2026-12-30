//! What the bytes mean.

use monomacro_core::expr::Value;
use monomacro_core::modules::memory::DataType;
use serde_json::{json, Value as Json};

/// Largest number whose neighbours a variable can still tell apart.
const EXACT: i128 = 1 << 53;

#[derive(Clone, Debug, PartialEq)]
pub enum Datum {
    Int(i128),
    Real(f64),
    Bool(bool),
    Pointer(u64),
    Text(String),
    Bytes(Vec<u8>),
}

/// How many bytes to read.
pub fn size(kind: DataType, is_32_bit: bool) -> usize {
    match kind {
        DataType::Int { bytes, .. } => bytes,
        DataType::Float => 4,
        DataType::Double => 8,
        DataType::Boolean => 1,
        DataType::Pointer => if is_32_bit { 4 } else { 8 },
        DataType::Text(n) | DataType::Bytes(n) => n,
        // Whole characters, and at least one.
        DataType::Text16(n) => (n & !1).max(2),
    }
}

/// `None` for NaN and infinity, which a variable cannot hold.
pub fn decode(kind: DataType, bytes: &[u8]) -> Option<Datum> {
    let raw = || bytes.iter().take(8).rev().fold(0u64, |n, b| n << 8 | u64::from(*b));
    let real = |n: f64| n.is_finite().then_some(Datum::Real(n));
    match kind {
        DataType::Int { bytes, signed } => {
            let unused = 64 - bytes as u32 * 8;
            Some(Datum::Int(if signed { i128::from((raw() << unused) as i64 >> unused) } else { raw().into() }))
        }
        // By way of its shortest form, so that 0.1 does not become 0.10000000149011612.
        DataType::Float => f32::from_bits(raw() as u32).to_string().parse().ok().and_then(real),
        DataType::Double => real(f64::from_bits(raw())),
        DataType::Boolean => Some(Datum::Bool(raw() != 0)),
        DataType::Pointer => Some(Datum::Pointer(raw())),
        DataType::Text(_) => {
            let end = bytes.iter().position(|b| *b == 0);
            let mut text = &bytes[..end.unwrap_or(bytes.len())];
            if let (None, Err(e)) = (end, std::str::from_utf8(text)) {
                // The limit may have cut the last character in half.
                if e.error_len().is_none() {
                    text = &text[..e.valid_up_to()];
                }
            }
            Some(Datum::Text(String::from_utf8_lossy(text).into_owned()))
        }
        DataType::Text16(_) => {
            let mut units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b)).collect();
            match units.iter().position(|u| *u == 0) {
                Some(end) => units.truncate(end),
                None if units.last().is_some_and(|u| (0xD800..0xDC00).contains(u)) => _ = units.pop(),
                None => {}
            }
            Some(Datum::Text(String::from_utf16_lossy(&units)))
        }
        DataType::Bytes(_) => Some(Datum::Bytes(bytes.to_vec())),
    }
}

impl Datum {
    pub fn value(&self) -> Value {
        match self {
            Datum::Int(n) if n.abs() > EXACT => n.to_string().as_str().into(),
            Datum::Int(n) => Value::Num(*n as f64),
            Datum::Real(n) => Value::Num(*n),
            Datum::Bool(b) => Value::Bool(*b),
            Datum::Pointer(at) => hex(*at).as_str().into(),
            Datum::Text(t) => t.as_str().into(),
            Datum::Bytes(b) => b.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ").as_str().into(),
        }
    }

    pub fn json(&self) -> Json {
        match (self, self.value()) {
            (Datum::Int(n), Value::Num(_)) => json!(*n as i64),
            (_, Value::Num(n)) => json!(n),
            (_, Value::Bool(b)) => json!(b),
            (_, value) => json!(value.to_text()),
        }
    }

    /// For the log. Texts and bytes may be private, so only their length is shown.
    pub fn shown(&self) -> String {
        match self {
            Datum::Text(t) => format!("text with {} character(s)", t.chars().count()),
            Datum::Bytes(b) => format!("{} byte(s)", b.len()),
            _ => self.value().to_text().into_owned(),
        }
    }

    /// `self - before` for numbers.
    pub fn minus(&self, before: &Datum) -> Option<Datum> {
        match (self, before) {
            (Datum::Int(a), Datum::Int(b)) => Some(Datum::Int(a - b)),
            (Datum::Real(a), Datum::Real(b)) => Some(Datum::Real(a - b)).filter(|d| matches!(d, Datum::Real(n) if n.is_finite())),
            _ => None,
        }
    }

    /// `None` for anything but numbers.
    pub fn is_below(&self, other: &Datum) -> Option<bool> {
        match (self, other) {
            (Datum::Int(a), Datum::Int(b)) => Some(a < b),
            (Datum::Real(a), Datum::Real(b)) => Some(a < b),
            _ => None,
        }
    }
}

pub fn hex(address: u64) -> String {
    format!("0x{address:X}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(bytes: usize, signed: bool) -> DataType {
        DataType::Int { bytes, signed }
    }

    #[test]
    fn numbers() {
        let all = [0xFF; 8];
        for bytes in [1, 2, 4, 8] {
            assert_eq!(decode(int(bytes, true), &all[..bytes]), Some(Datum::Int(-1)));
            assert_eq!(decode(int(bytes, false), &all[..bytes]), Some(Datum::Int((1i128 << (bytes * 8)) - 1)));
        }
        assert_eq!(decode(int(2, true), &[0x34, 0x12]), Some(Datum::Int(0x1234)));
        assert_eq!(decode(int(4, true), &i32::MIN.to_le_bytes()), Some(Datum::Int(i32::MIN.into())));
        assert_eq!(decode(DataType::Float, &0.1f32.to_le_bytes()), Some(Datum::Real(0.1)));
        assert_eq!(decode(DataType::Double, &(-2.5f64).to_le_bytes()), Some(Datum::Real(-2.5)));
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(decode(DataType::Float, &bad.to_le_bytes()), None);
            assert_eq!(decode(DataType::Double, &f64::from(bad).to_le_bytes()), None);
        }
        assert_eq!(decode(DataType::Boolean, &[2]), Some(Datum::Bool(true)));
        assert_eq!(decode(DataType::Pointer, &[0, 0, 0x40, 0]).unwrap().value(), "0x400000".into());
    }

    #[test]
    fn large_numbers_keep_all_digits() {
        let datum = decode(int(8, false), &[0xFF; 8]).unwrap();
        assert_eq!((datum.value(), datum.json()), ("18446744073709551615".into(), json!("18446744073709551615")));
        assert_eq!(datum.minus(&Datum::Int(i128::from(u64::MAX) - 3)), Some(Datum::Int(3)));
        assert_eq!(Datum::Int(EXACT).value(), Value::Num(9007199254740992.0));
        assert_eq!(Datum::Int(5).json().to_string(), "5");
        assert_eq!(Datum::Real(f64::MAX).minus(&Datum::Real(f64::MIN)), None);
    }

    #[test]
    fn texts() {
        let text = |kind, bytes: &[u8]| match decode(kind, bytes) {
            Some(Datum::Text(t)) => t,
            other => panic!("{other:?}"),
        };
        assert_eq!(text(DataType::Text(9), b"abc\0def"), "abc");
        assert_eq!(text(DataType::Text(9), b"\0"), "");
        // Cut in the middle of ä, and not text at all
        assert_eq!(text(DataType::Text(9), &[b'a', 0xC3]), "a");
        assert_eq!(text(DataType::Text(9), &[b'a', 0xC3, 0]), "a\u{fffd}");
        assert_eq!(text(DataType::Text(9), &[0xFF, b'a']), "\u{fffd}a");
        let wide: Vec<u8> = "hé😀".encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(text(DataType::Text16(9), &wide), "hé😀");
        assert_eq!(text(DataType::Text16(9), &wide[..6]), "hé");
        assert_eq!(size(DataType::Text16(7), false), 6);
        assert_eq!(size(DataType::Text16(1), false), 2);
        let bytes = decode(DataType::Bytes(2), &[0, 0xAB]).unwrap();
        assert_eq!((bytes.value(), bytes.shown()), ("00 AB".into(), "2 byte(s)".into()));
        assert!(!Datum::Text("secret".into()).shown().contains("secret"));
    }
}
