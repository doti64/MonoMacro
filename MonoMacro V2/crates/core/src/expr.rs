//! The expression language for variables: numbers, "text", true/false,
//! arithmetic, comparisons, and / or / not, parentheses and a few functions.
//! Expressions are parsed once and interpreted; variables are resolved to
//! slots when a macro is compiled. Mirrors `src/core/expressions.ts`.

use crate::picture::Image;
use crate::tags::{self, Tag};
use crate::util::{js_number, js_round, parse_js_number};
use chrono::{DateTime, FixedOffset};
use serde_json::Value as Json;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Num(f64),
    Text(Arc<str>),
    Bool(bool),
    Image(Image),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ValueType {
    #[default]
    Number,
    Text,
    Boolean,
    Image,
}

impl Default for Value {
    fn default() -> Self {
        Value::Num(0.0)
    }
}

impl From<&str> for Value {
    fn from(s: &str) -> Self {
        Value::Text(s.into())
    }
}

impl Serialize for Value {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Value::Num(n) => crate::model::ser_num(n, s),
            Value::Text(t) => s.serialize_str(t),
            Value::Bool(b) => s.serialize_bool(*b),
            // Images only exist during a run.
            Value::Image(_) => s.serialize_str(""),
        }
    }
}

impl<'de> Deserialize<'de> for Value {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let raw = serde_json::Value::deserialize(d)?;
        Ok(Value::from_json(&raw).unwrap_or_default())
    }
}

impl Value {
    pub fn from_json(raw: &serde_json::Value) -> Option<Value> {
        match raw {
            serde_json::Value::Number(n) => n.as_f64().map(Value::Num),
            serde_json::Value::String(s) => Some(Value::Text(s.as_str().into())),
            serde_json::Value::Bool(b) => Some(Value::Bool(*b)),
            _ => None,
        }
    }

    pub fn default_of(kind: ValueType) -> Value {
        match kind {
            ValueType::Number => Value::Num(0.0),
            ValueType::Text => Value::Text("".into()),
            ValueType::Boolean => Value::Bool(false),
            ValueType::Image => Value::Image(None),
        }
    }

    pub fn number(&self) -> Result<f64, String> {
        let n = match self {
            Value::Bool(b) => return Ok(f64::from(u8::from(*b))),
            Value::Num(n) => n.is_finite().then_some(*n),
            Value::Text(t) => parse_js_number(t),
            Value::Image(_) => return Err("An image is not a number.".into()),
        };
        n.ok_or_else(|| format!("{} is not a number.", self.to_json_text()))
    }

    pub fn truthy(&self) -> bool {
        match self {
            Value::Text(t) => !t.is_empty() && &**t != "false",
            Value::Num(n) => *n != 0.0,
            Value::Bool(b) => *b,
            Value::Image(i) => i.is_some(),
        }
    }

    pub fn to_text(&self) -> Cow<'_, str> {
        match self {
            Value::Num(n) => Cow::Owned(js_number(*n)),
            Value::Text(t) => Cow::Borrowed(t),
            Value::Bool(b) => Cow::Borrowed(if *b { "true" } else { "false" }),
            Value::Image(None) => Cow::Borrowed(""),
            Value::Image(Some(i)) => Cow::Owned(format!("image {}", i.size())),
        }
    }

    pub fn convert(self, kind: ValueType) -> Result<Value, String> {
        Ok(match (kind, self) {
            (ValueType::Image, v @ Value::Image(_)) => v,
            (ValueType::Image, Value::Text(t)) if t.is_empty() => Value::Image(None),
            (ValueType::Image, _) => return Err("Only an image can be stored in an image variable.".into()),
            (ValueType::Text, Value::Image(_)) => return Err("An image can only be stored in an image variable.".into()),
            (ValueType::Number, v) => Value::Num(v.number()?),
            (ValueType::Text, v @ Value::Text(_)) => v,
            (ValueType::Text, v) => Value::Text(v.to_text().into()),
            (ValueType::Boolean, v) => Value::Bool(v.truthy()),
        })
    }

    /// `JSON.stringify`.
    pub fn to_json_text(&self) -> String {
        match self {
            Value::Text(t) => serde_json::to_string(&**t).unwrap_or_default(),
            Value::Num(n) if !n.is_finite() => "null".into(),
            Value::Image(None) => "no image".into(),
            v => v.to_text().into_owned(),
        }
    }

    /// Expression that yields this value.
    pub fn literal(&self) -> String {
        let Value::Text(t) = self else { return if matches!(self, Value::Image(None)) { "no image".into() } else { self.to_text().into_owned() } };
        let mut out = String::with_capacity(t.len() + 2);
        out.push('"');
        for c in t.chars() {
            match c {
                '\\' | '"' => out.extend(['\\', c]),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c => out.push(c),
            }
        }
        out.push('"');
        out
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    Local(usize),
    Shared(usize),
    /// Not a variable, but a built-in value like the time.
    Tag(Tag),
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Func {
    Min,
    Max,
    Round,
    Floor,
    Ceil,
    Abs,
    Random,
    Length,
    Contains,
    Number,
    Text,
    Json,
    JsonCount,
    IsJson,
    Quote,
    Encode,
    Upper,
    Lower,
    Capitalize,
    Trim,
    Replace,
    Substring,
    Find,
    Count,
    StartsWith,
    EndsWith,
    Before,
    After,
    Split,
    Repeat,
    Pad,
    Fixed,
    If,
    Duration,
    FormatTime,
    TaskRunning,
    TasksRunning,
    ColorMatch,
}

const FUNCTIONS: &[(&str, Func, usize, usize, &str)] = &[
    ("min", Func::Min, 1, 20, "min(a, b)"),
    ("max", Func::Max, 1, 20, "max(a, b)"),
    ("round", Func::Round, 1, 1, "round(x)"),
    ("floor", Func::Floor, 1, 1, "floor(x)"),
    ("ceil", Func::Ceil, 1, 1, "ceil(x)"),
    ("abs", Func::Abs, 1, 1, "abs(x)"),
    ("random", Func::Random, 2, 2, "random(from, to)"),
    ("length", Func::Length, 1, 1, "length(text)"),
    ("contains", Func::Contains, 2, 2, "contains(text, part)"),
    ("number", Func::Number, 1, 1, "number(x)"),
    ("text", Func::Text, 1, 1, "text(x)"),
    ("json", Func::Json, 1, 2, "json(text, \"path\")"),
    ("json_count", Func::JsonCount, 1, 2, "json_count(text, \"path\")"),
    ("is_json", Func::IsJson, 1, 1, "is_json(text)"),
    ("quote", Func::Quote, 1, 1, "quote(text)"),
    ("encode", Func::Encode, 1, 1, "encode(text)"),
    ("upper", Func::Upper, 1, 1, "upper(text)"),
    ("lower", Func::Lower, 1, 1, "lower(text)"),
    ("capitalize", Func::Capitalize, 1, 1, "capitalize(text)"),
    ("trim", Func::Trim, 1, 1, "trim(text)"),
    ("replace", Func::Replace, 3, 3, "replace(text, old, new)"),
    ("substring", Func::Substring, 2, 3, "substring(text, start, length)"),
    ("find", Func::Find, 2, 2, "find(text, part)"),
    ("count", Func::Count, 2, 2, "count(text, part)"),
    ("starts_with", Func::StartsWith, 2, 2, "starts_with(text, part)"),
    ("ends_with", Func::EndsWith, 2, 2, "ends_with(text, part)"),
    ("before", Func::Before, 2, 2, "before(text, part)"),
    ("after", Func::After, 2, 2, "after(text, part)"),
    ("split", Func::Split, 3, 3, "split(text, separator, index)"),
    ("repeat", Func::Repeat, 2, 2, "repeat(text, times)"),
    ("pad", Func::Pad, 2, 3, "pad(text, length, fill)"),
    ("fixed", Func::Fixed, 2, 2, "fixed(x, decimals)"),
    ("if", Func::If, 3, 3, "if(condition, then, else)"),
    ("duration", Func::Duration, 1, 1, "duration(seconds)"),
    ("format_time", Func::FormatTime, 1, 2, "format_time(\"yyyy-MM-dd HH:mm\", timestamp)"),
    ("task_running", Func::TaskRunning, 1, 1, "task_running(\"name\")"),
    ("tasks_running", Func::TasksRunning, 0, 0, "tasks_running()"),
    ("color_match", Func::ColorMatch, 2, 3, "color_match(color, \"#ff0000\", tolerance)"),
];
/// Functions up to here cannot be variable names. Macros may already have
/// variables with the names of newer ones, which works too: only `name(` is a call.
const RESERVED: usize = 11;

#[derive(Clone, Debug)]
pub enum Expr {
    Value(Value),
    Var(Arc<str>, Slot),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    Binary(BinOp, Box<Expr>, Box<Expr>),
    Call(FnRef, Vec<Expr>),
    /// A text with tags, made of its pieces.
    Join(Vec<Expr>),
}

#[derive(Clone, Copy, Debug)]
pub struct BinOp(Op);
#[derive(Clone, Copy, Debug)]
pub struct FnRef(Func);

pub(crate) const MAX_LENGTH: usize = 1000;
const MAX_DEPTH: usize = 500;
const MAX_TEXT: usize = 100_000;
/// Longest text that a function or a text with tags gives, in bytes.
const MAX_RESULT: usize = crate::modules::MAX_TEXT;

fn is_ident(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Why a name cannot be used for a variable.
pub fn variable_name_error(name: &str) -> Option<String> {
    if !is_ident(name) {
        return Some("Use letters, digits and _ only, and do not start with a digit.".into());
    }
    if matches!(name, "true" | "false" | "and" | "or" | "not") || FUNCTIONS[..RESERVED].iter().any(|f| f.0 == name) {
        return Some(format!("\"{name}\" is a reserved word."));
    }
    (name.len() > 40).then(|| "Use at most 40 characters.".into())
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Num(f64, String),
    Str(String, String),
    Id(String),
    Op(&'static str),
    End,
}

impl Token {
    fn text(&self) -> &str {
        match self {
            Token::Num(_, t) | Token::Str(_, t) | Token::Id(t) => t,
            Token::Op(t) => t,
            Token::End => "",
        }
    }

    /// Operator symbol, with `and` / `or` / `not` mapped to theirs.
    fn op(&self) -> Option<&str> {
        match self {
            Token::Op(t) => Some(t),
            Token::Id(t) => match t.as_str() {
                "and" => Some("&&"),
                "or" => Some("||"),
                "not" => Some("!"),
                _ => None,
            },
            _ => None,
        }
    }
}

fn tokenize(src: &str) -> Result<Vec<Token>, String> {
    if src.encode_utf16().count() > MAX_LENGTH {
        return Err(format!("Expressions can have at most {MAX_LENGTH} characters."));
    }
    const SYMBOLS: [&str; 17] =
        ["==", "!=", "<=", ">=", "&&", "||", "-", "+", "*", "/", "%", "<", ">", "!", "(", ")", ","];
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() || c == '\u{feff}' {
            i += 1;
            continue;
        }
        let digit = |at: usize| chars.get(at).is_some_and(char::is_ascii_digit);
        if digit(i) || (c == '.' && digit(i + 1)) {
            let start = i;
            while digit(i) {
                i += 1;
            }
            if chars.get(i) == Some(&'.') && digit(i + 1) {
                i += 1;
                while digit(i) {
                    i += 1;
                }
            }
            let text: String = chars[start..i].iter().collect();
            // More digits than fit give infinity, reported when evaluated.
            out.push(Token::Num(text.parse().unwrap_or(f64::INFINITY), text));
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while chars.get(i).is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_') {
                i += 1;
            }
            out.push(Token::Id(chars[start..i].iter().collect()));
            continue;
        }
        if c == '"' || c == '\'' {
            let start = i;
            let mut text = String::new();
            i += 1;
            while i < chars.len() && chars[i] != c {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    i += 1;
                    text.push(match chars[i] {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        other => other,
                    });
                } else {
                    text.push(chars[i]);
                }
                i += 1;
            }
            if i >= chars.len() {
                return Err("A text is missing its closing quote.".into());
            }
            i += 1;
            out.push(Token::Str(text, chars[start..i].iter().collect()));
            continue;
        }
        let rest: String = chars[i..(i + 2).min(chars.len())].iter().collect();
        match SYMBOLS.iter().find(|s| rest.starts_with(**s)) {
            Some(s) => {
                out.push(Token::Op(s));
                i += s.len();
            }
            None if c == '=' => return Err("Use == to compare values.".into()),
            None => return Err(format!("Unexpected character \"{c}\".")),
        }
    }
    out.push(Token::End);
    Ok(out)
}

const LEVELS: [&[(&str, Op)]; 6] = [
    &[("||", Op::Or)],
    &[("&&", Op::And)],
    &[("==", Op::Eq), ("!=", Op::Ne)],
    &[("<", Op::Lt), ("<=", Op::Le), (">", Op::Gt), (">=", Op::Ge)],
    &[("+", Op::Add), ("-", Op::Sub)],
    &[("*", Op::Mul), ("/", Op::Div), ("%", Op::Rem)],
];

struct Parser {
    tokens: Vec<Token>,
    at: usize,
    depth: usize,
}

impl Parser {
    fn op(&self) -> Option<&str> {
        self.tokens[self.at].op()
    }

    fn enter(&mut self) -> Result<(), String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("The expression is nested too deeply.".into());
        }
        Ok(())
    }

    fn close(&mut self) -> Result<(), String> {
        if self.op() == Some(")") {
            self.at += 1;
            return Ok(());
        }
        Err(match &self.tokens[self.at] {
            Token::End => "Expected \")\" at the end.".into(),
            t => format!("Expected \")\" before \"{}\".", t.text()),
        })
    }

    fn binary(&mut self, level: usize) -> Result<Expr, String> {
        let Some(ops) = LEVELS.get(level) else { return self.unary() };
        self.enter()?;
        let mut a = self.binary(level + 1)?;
        while let Some(op) = self.op().and_then(|t| ops.iter().find(|(s, _)| *s == t)).map(|(_, op)| *op) {
            self.at += 1;
            a = Expr::Binary(BinOp(op), Box::new(a), Box::new(self.binary(level + 1)?));
        }
        self.depth -= 1;
        Ok(a)
    }

    fn unary(&mut self) -> Result<Expr, String> {
        let wrap: fn(Box<Expr>) -> Expr = match self.op() {
            Some("-") => Expr::Neg,
            Some("!") => Expr::Not,
            _ => return self.primary(),
        };
        self.at += 1;
        self.enter()?;
        let inner = self.unary()?;
        self.depth -= 1;
        Ok(wrap(Box::new(inner)))
    }

    fn primary(&mut self) -> Result<Expr, String> {
        let token = self.tokens[self.at].clone();
        match token {
            Token::Num(n, _) => {
                self.at += 1;
                Ok(Expr::Value(Value::Num(n)))
            }
            Token::Str(s, _) => {
                self.at += 1;
                Ok(Expr::Value(Value::Text(s.into())))
            }
            Token::Id(ref name) if token.op().is_none() => {
                self.at += 1;
                if name == "true" || name == "false" {
                    return Ok(Expr::Value(Value::Bool(name == "true")));
                }
                if self.op() != Some("(") {
                    return Ok(Expr::Var(name.as_str().into(), Slot::Unknown));
                }
                self.at += 1;
                let mut args = Vec::new();
                if self.op() != Some(")") {
                    args.push(self.binary(0)?);
                    while self.op() == Some(",") {
                        self.at += 1;
                        args.push(self.binary(0)?);
                    }
                }
                self.close()?;
                let Some((_, func, min, max, usage)) = FUNCTIONS.iter().find(|f| f.0 == name) else {
                    return Err(format!("Unknown function \"{name}\"."));
                };
                if args.len() < *min || args.len() > *max {
                    return Err(format!("Use {usage}."));
                }
                Ok(Expr::Call(FnRef(*func), args))
            }
            _ if token.op() == Some("(") => {
                self.at += 1;
                let inner = self.binary(0)?;
                self.close()?;
                Ok(inner)
            }
            Token::End if self.at == 0 => Err("Enter a value or expression.".into()),
            Token::End => Err("The expression is incomplete.".into()),
            t => Err(format!("Unexpected \"{}\".", t.text())),
        }
    }
}

pub fn unknown_variable(name: &str) -> String {
    format!("Unknown variable \"{name}\". Put text in quotes: \"{name}\".")
}

pub trait Env {
    fn get(&self, slot: Slot) -> Option<Value>;
    fn random(&mut self) -> f64;
    /// The local time now, or at a Unix time in seconds.
    fn local_time(&self, at: Option<f64>) -> Option<DateTime<FixedOffset>> {
        tags::local_time(at)
    }
    fn run_info(&self) -> tags::RunInfo<'_> {
        tags::RunInfo::default()
    }
    fn task_running(&self, _name: &str) -> bool {
        false
    }
    fn tasks_running(&self) -> usize {
        0
    }
}

impl Expr {
    pub fn parse(src: &str) -> Result<Expr, String> {
        let mut p = Parser { tokens: tokenize(src)?, at: 0, depth: 0 };
        let expr = p.binary(0)?;
        match &p.tokens[p.at] {
            Token::End => Ok(expr),
            t => Err(format!("Unexpected \"{}\".", t.text())),
        }
    }

    /// Visits the variables from left to right.
    pub fn each_var(&mut self, f: &mut impl FnMut(&Arc<str>, &mut Slot)) {
        match self {
            Expr::Value(_) => {}
            Expr::Var(name, slot) => f(name, slot),
            Expr::Not(a) | Expr::Neg(a) => a.each_var(f),
            Expr::Binary(_, a, b) => {
                a.each_var(f);
                b.each_var(f);
            }
            Expr::Call(_, args) | Expr::Join(args) => args.iter_mut().for_each(|a| a.each_var(f)),
        }
    }

    pub fn eval(&self, env: &mut impl Env) -> Result<Value, String> {
        match self.run(env)? {
            Value::Num(n) if !n.is_finite() => Err("The result is not a finite number.".into()),
            v => Ok(v),
        }
    }

    fn run(&self, env: &mut impl Env) -> Result<Value, String> {
        match self {
            Expr::Value(v) => Ok(v.clone()),
            Expr::Var(_, Slot::Tag(tag)) => tag.value(env),
            Expr::Var(name, slot) => env.get(*slot).ok_or_else(|| unknown_variable(name)),
            Expr::Not(a) => Ok(Value::Bool(!a.run(env)?.truthy())),
            Expr::Neg(a) => Ok(Value::Num(-a.run(env)?.number()?)),
            // Only calculates the part that is used.
            Expr::Call(FnRef(Func::If), args) => args[if args[0].run(env)?.truthy() { 1 } else { 2 }].run(env),
            Expr::Join(parts) => {
                let mut out = String::new();
                for part in parts {
                    out.push_str(&part.eval(env)?.to_text());
                    check_length(out.len())?;
                }
                Ok(Value::Text(out.into()))
            }
            Expr::Call(f, args) => {
                let args = args.iter().map(|a| a.run(env)).collect::<Result<Vec<_>, _>>()?;
                call(f.0, &args, env)
            }
            Expr::Binary(op, a, b) => {
                let a = a.run(env)?;
                match op.0 {
                    Op::And => return Ok(Value::Bool(a.truthy() && b.run(env)?.truthy())),
                    Op::Or => return Ok(Value::Bool(a.truthy() || b.run(env)?.truthy())),
                    _ => {}
                }
                binary(op.0, a, b.run(env)?)
            }
        }
    }
}

fn same(a: &Value, b: &Value) -> bool {
    if std::mem::discriminant(a) == std::mem::discriminant(b) {
        a == b
    } else {
        a.to_text() == b.to_text()
    }
}

fn binary(op: Op, a: Value, b: Value) -> Result<Value, String> {
    let texts = (matches!(a, Value::Text(_)), matches!(b, Value::Text(_)));
    match op {
        Op::Eq => return Ok(Value::Bool(same(&a, &b))),
        Op::Ne => return Ok(Value::Bool(!same(&a, &b))),
        Op::Add if texts.0 || texts.1 => {
            let text = format!("{}{}", a.to_text(), b.to_text());
            if text.len() > MAX_TEXT && text.encode_utf16().count() > MAX_TEXT {
                return Err("The text is too long.".into());
            }
            return Ok(Value::Text(text.into()));
        }
        Op::Lt | Op::Le | Op::Gt | Op::Ge if texts == (true, true) => {
            return Ok(Value::Bool(ordered(op, a.to_text().encode_utf16().cmp(b.to_text().encode_utf16()))));
        }
        _ => {}
    }
    let (x, y) = (a.number()?, b.number()?);
    if matches!(op, Op::Div | Op::Rem) && y == 0.0 {
        return Err("Division by zero.".into());
    }
    Ok(match op {
        Op::Add => Value::Num(x + y),
        Op::Sub => Value::Num(x - y),
        Op::Mul => Value::Num(x * y),
        Op::Div => Value::Num(x / y),
        Op::Rem => Value::Num(x % y),
        _ => Value::Bool(ordered(op, x.partial_cmp(&y).unwrap_or(Ordering::Equal))),
    })
}

fn ordered(op: Op, ord: Ordering) -> bool {
    match op {
        Op::Lt => ord.is_lt(),
        Op::Le => ord.is_le(),
        Op::Gt => ord.is_gt(),
        _ => ord.is_ge(),
    }
}

/// The part of a JSON text at a path like `items[0].name`; `null` if there is none.
fn json_part(args: &[Value]) -> Result<Json, String> {
    let source = args[0].to_text();
    // Nothing was received yet, e.g. because a dry run skips the request.
    if source.trim().is_empty() {
        return Ok(Json::Null);
    }
    let mut at: Json = serde_json::from_str(source.trim_start_matches('\u{feff}')).map_err(|e| format!("The text is not valid JSON: {e}."))?;
    let path = args.get(1).map(Value::to_text).unwrap_or_default();
    let mut rest = &*path;
    while !rest.is_empty() {
        let key;
        if let Some(inner) = rest.strip_prefix('[') {
            let bad = || format!("\"{path}\" is not a valid path. Use a path like \"items[0].name\".");
            // Names with special characters: ["first.name"]
            if inner.starts_with('"') {
                let mut names = serde_json::Deserializer::from_str(inner).into_iter::<String>();
                key = names.next().and_then(Result::ok).ok_or_else(bad)?;
                rest = inner[names.byte_offset()..].strip_prefix(']').ok_or_else(bad)?;
            } else {
                let (index, after) = inner.split_once(']').ok_or_else(bad)?;
                (key, rest) = (index.trim().to_owned(), after);
            }
        } else {
            let end = rest.find(['.', '[']).unwrap_or(rest.len());
            (key, rest) = (rest[..end].to_owned(), &rest[end..]);
        }
        rest = rest.strip_prefix('.').unwrap_or(rest);
        at = match &mut at {
            Json::Object(map) => map.get_mut(&key).map(Json::take),
            Json::Array(list) => key.parse::<usize>().ok().and_then(|i| list.get_mut(i)).map(Json::take),
            _ => None,
        }
        .unwrap_or(Json::Null);
    }
    Ok(at)
}

/// Objects and lists stay JSON text, so that `json` can be used on them again.
fn json_value(v: &Json) -> Value {
    match v {
        Json::Null => Value::Text("".into()),
        v => Value::from_json(v).unwrap_or_else(|| Value::Text(v.to_string().into())),
    }
}

fn check_length(bytes: usize) -> Result<(), String> {
    if bytes > MAX_RESULT { Err("The text is too long.".into()) } else { Ok(()) }
}

/// Position or length as a whole number.
fn whole(n: f64) -> i64 {
    js_round(n) as i64
}

/// Counts like `length`, but never cuts a character such as an emoji in half.
fn substring(text: &str, start: i64, length: Option<i64>) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let size = units.len() as i64;
    let start = if start < 0 { (size + start).max(0) } else { start.min(size) };
    let end = length.map_or(size, |n| start.saturating_add(n.max(0)).min(size));
    let mut part = &units[start as usize..end as usize];
    if part.first().is_some_and(|u| (0xdc00..0xe000).contains(u)) {
        part = &part[1..];
    }
    if part.last().is_some_and(|u| (0xd800..0xdc00).contains(u)) {
        part = &part[..part.len() - 1];
    }
    String::from_utf16_lossy(part)
}

/// Entry of a list of pieces; negative numbers count from the end.
fn piece(text: &str, separator: &str, index: i64) -> String {
    let mut parts = if separator.is_empty() { vec![text] } else { text.split(separator).collect() };
    let index = if index < 0 { parts.len() as i64 + index } else { index };
    usize::try_from(index).ok().filter(|i| *i < parts.len()).map(|i| parts.swap_remove(i).to_owned()).unwrap_or_default()
}

fn call(f: Func, args: &[Value], env: &mut impl Env) -> Result<Value, String> {
    let n = |i: usize| args[i].number();
    let t = |i: usize| args[i].to_text();
    let text = |s: String| Value::Text(s.into());
    Ok(match f {
        Func::Min | Func::Max => {
            let mut best = n(0)?;
            for i in 1..args.len() {
                let x = n(i)?;
                best = if f == Func::Min { best.min(x) } else { best.max(x) };
            }
            Value::Num(best)
        }
        Func::Round => Value::Num(js_round(n(0)?)),
        Func::Floor => Value::Num(n(0)?.floor()),
        Func::Ceil => Value::Num(n(0)?.ceil()),
        Func::Abs => Value::Num(n(0)?.abs()),
        Func::Random => {
            let (a, b) = (n(0)?, n(1)?);
            let (lo, hi) = (a.min(b).ceil(), a.max(b).floor());
            Value::Num(hi.min(lo + (env.random() * (hi - lo + 1.0)).floor()))
        }
        Func::TaskRunning => Value::Bool(env.task_running(&args[0].to_text())),
        Func::TasksRunning => Value::Num(env.tasks_running() as f64),
        Func::Length => Value::Num(args[0].to_text().encode_utf16().count() as f64),
        Func::Contains => Value::Bool(args[0].to_text().contains(&*args[1].to_text())),
        Func::Number => Value::Num(n(0)?),
        Func::Text => Value::Text(args[0].to_text().into()),
        Func::Json => json_value(&json_part(args)?),
        Func::JsonCount => match json_part(args)? {
            Json::Array(list) => Value::Num(list.len() as f64),
            Json::Object(map) => Value::Num(map.len() as f64),
            _ => Value::Num(0.0),
        },
        Func::IsJson => Value::Bool(serde_json::from_str::<serde::de::IgnoredAny>(&args[0].to_text()).is_ok()),
        Func::Quote => Value::Text(serde_json::to_string(&args[0].to_text()).map_err(|e| e.to_string())?.into()),
        Func::Encode => Value::Text(crate::util::url_encode(&args[0].to_text()).into()),
        Func::Upper => text(t(0).to_uppercase()),
        Func::Lower => text(t(0).to_lowercase()),
        Func::Capitalize => {
            let source = t(0);
            let mut chars = source.chars();
            text(chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default())
        }
        Func::Trim => text(t(0).trim().to_owned()),
        Func::Replace => {
            let (source, old, new) = (t(0), t(1), t(2));
            if old.is_empty() {
                return Ok(text(source.into_owned()));
            }
            // Checked before, so that a huge text is never built.
            let hits = source.matches(&*old).count();
            check_length((source.len() - hits * old.len()).saturating_add(hits.saturating_mul(new.len())))?;
            text(source.replace(&*old, &new))
        }
        Func::Substring => text(substring(&t(0), whole(n(1)?), args.get(2).map(Value::number).transpose()?.map(whole))),
        Func::Find => {
            let source = t(0);
            Value::Num(source.find(&*t(1)).map_or(-1.0, |at| source[..at].encode_utf16().count() as f64))
        }
        Func::Count => Value::Num(if t(1).is_empty() { 0.0 } else { t(0).matches(&*t(1)).count() as f64 }),
        Func::StartsWith => Value::Bool(t(0).starts_with(&*t(1))),
        Func::EndsWith => Value::Bool(t(0).ends_with(&*t(1))),
        // The whole text if the part is missing, so that "a.b" and "a" both have an "a" before the dot.
        Func::Before => text(t(0).split_once(&*t(1)).map_or_else(|| t(0).into_owned(), |(a, _)| a.to_owned())),
        Func::After => text(t(0).split_once(&*t(1)).map(|(_, b)| b.to_owned()).unwrap_or_default()),
        Func::Split => text(piece(&t(0), &t(1), whole(n(2)?))),
        Func::Repeat => {
            let times = whole(n(1)?).max(0) as usize;
            check_length(t(0).len().saturating_mul(times))?;
            text(t(0).repeat(if t(0).is_empty() { 0 } else { times }))
        }
        Func::Pad => {
            let (source, fill) = (t(0), args.get(2).map_or(" ".into(), Value::to_text));
            let missing = (whole(n(1)?).max(0) as usize).saturating_sub(source.chars().count());
            check_length(missing.saturating_mul(4).saturating_add(source.len()))?;
            text(fill.chars().cycle().take(missing).chain(source.chars()).collect())
        }
        Func::Fixed => {
            let out = format!("{:.*}", whole(n(1)?).clamp(0, 10) as usize, n(0)?);
            // Not "-0.00"
            let zero = out.bytes().all(|b| matches!(b, b'-' | b'0' | b'.'));
            text(if zero { out.trim_start_matches('-').to_owned() } else { out })
        }
        Func::ColorMatch => {
            let color = |i: usize| crate::condition::parse_hex(&t(i)).ok_or_else(|| format!("\"{}\" is not a color. Use a value like \"#ff0000\".", crate::util::truncate(&t(i), 40)));
            let limit = crate::condition::channel_limit(args.get(2).map_or(Ok(10.0), Value::number)?.clamp(0.0, 100.0));
            Value::Bool(color(0)?.iter().zip(color(1)?).all(|(a, b)| a.abs_diff(b) <= limit))
        }
        Func::Duration => text(tags::duration(n(0)?)),
        Func::FormatTime => {
            let at = args.get(1).map(Value::number).transpose()?;
            let time = env.local_time(at).ok_or("This is not a valid time. Use seconds since 1970, as in Timestamp.")?;
            let out = tags::format_time(&time, &t(0));
            check_length(out.len())?;
            text(out)
        }
        // See `Expr::run`.
        Func::If => args[if args[0].truthy() { 1 } else { 2 }].clone(),
    })
}

/// Syntax problems and unknown variables, or `None` when the expression can run.
pub fn expression_error(src: &str, known: &HashSet<&str>) -> Option<String> {
    let mut expr = match Expr::parse(src) {
        Ok(e) => e,
        Err(e) => return Some(e),
    };
    let mut problem = None;
    expr.each_var(&mut |name, _| {
        if problem.is_none() && !known.contains(&**name) && tags::find(name).is_none() {
            problem = Some(unknown_variable(name));
        }
    });
    problem
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoVars;
    impl Env for NoVars {
        fn get(&self, _: Slot) -> Option<Value> {
            None
        }
        fn random(&mut self) -> f64 {
            0.5
        }
    }

    fn eval(src: &str) -> Result<Value, String> {
        Expr::parse(src)?.eval(&mut NoVars)
    }

    #[test]
    fn deep_nesting_is_an_error_not_a_crash() {
        assert!(eval(&"(".repeat(900)).unwrap_err().contains("nested too deeply"));
        assert!(eval(&"-".repeat(900)).unwrap_err().contains("nested too deeply"));
        assert_eq!(eval(&vec!["1"; 500].join("+")), Ok(Value::Num(500.0)));
        assert!(eval(&"1".repeat(400)).is_err(), "infinite literal");
    }

    #[test]
    fn json_functions() {
        let doc = Value::from(r#"{"items":[{"name":"a b","n":2.5,"ok":true,"none":null}],"x.y":{"z":[1,2,3]}}"#).literal();
        let get = |path: &str| eval(&format!("json({doc}, {})", Value::from(path).literal())).unwrap();
        assert_eq!(get("items[0].name"), "a b".into());
        assert_eq!(get("items.0.n"), Value::Num(2.5));
        assert_eq!(get("items[0].ok"), Value::Bool(true));
        assert_eq!(get("items[0].none"), "".into());
        assert_eq!(get("items[7].name.deeper"), "".into());
        assert_eq!(get("[\"x.y\"].z"), "[1,2,3]".into());
        assert_eq!(eval(&format!("json_count({doc}, 'items')")), Ok(Value::Num(1.0)));
        assert_eq!(eval("json('[10,20]', 1)"), Ok(Value::Num(20.0)));
        assert_eq!(eval("json('', 'a') + json_count(' ')"), Ok("0".into()));
        assert!(eval("json('<html>', 'a')").unwrap_err().contains("not valid JSON"));
        assert!(eval("json('{}', '[a')").unwrap_err().contains("not a valid path"));
        assert_eq!(eval("is_json('[1') or not is_json('[1]')"), Ok(Value::Bool(false)));
        assert_eq!(eval(r#"json(quote("say 'hi'"))"#), Ok("say 'hi'".into()));
        assert_eq!(eval("color_match('#00ff00', '19E619')"), Ok(Value::Bool(true)));
        assert_eq!(eval("color_match('#00ff00', '#1ae600')"), Ok(Value::Bool(true)));
        assert_eq!(eval("color_match('#00ff00', '#1be600')"), Ok(Value::Bool(false)));
        assert_eq!(eval("color_match('#0f0', '#00ff00', 0)"), Ok(Value::Bool(true)));
        assert!(eval("color_match('', '#00ff00')").unwrap_err().contains("not a color"));
        assert_eq!(eval("encode('a b&c=ü')"), Ok("a%20b%26c%3D%C3%BC".into()));
        assert_eq!(variable_name_error("json"), None);
    }

    #[test]
    fn literals_round_trip() {
        for v in [Value::from("a \"b\" \\ \n\t"), Value::Num(-1.5), Value::Bool(true)] {
            assert_eq!(eval(&v.literal()), Ok(v));
        }
    }
}
