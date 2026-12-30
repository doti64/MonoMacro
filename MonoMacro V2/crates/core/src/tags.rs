//! Tags in texts, such as `Started at ${Time}`. A tag holds an expression, so
//! variables, functions and the built-in values below all work. Whatever is
//! no valid tag stays as it is, because texts can contain `${…}` of their own.
//! Mirrors `src/core/tags.ts`.

use crate::expr::{Env, Expr, Slot, Value, MAX_LENGTH};
use chrono::{DateTime, Datelike, FixedOffset, Local, TimeZone, Timelike};

/// Built-in values. Variables of the same name hide them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tag {
    Time,
    Time24,
    Date,
    LongDate,
    Weekday,
    Year,
    Month,
    Day,
    Hour,
    Minute,
    Second,
    Timestamp,
    FileTime,
    StartTime,
    Elapsed,
    ElapsedSeconds,
    Macro,
    Script,
    Repeat,
}

pub const TAGS: [(&str, Tag); 19] = [
    ("Time", Tag::Time),
    ("Time24", Tag::Time24),
    ("Date", Tag::Date),
    ("LongDate", Tag::LongDate),
    ("Weekday", Tag::Weekday),
    ("Year", Tag::Year),
    ("Month", Tag::Month),
    ("Day", Tag::Day),
    ("Hour", Tag::Hour),
    ("Minute", Tag::Minute),
    ("Second", Tag::Second),
    ("Timestamp", Tag::Timestamp),
    ("FileTime", Tag::FileTime),
    ("StartTime", Tag::StartTime),
    ("Elapsed", Tag::Elapsed),
    ("ElapsedSeconds", Tag::ElapsedSeconds),
    ("Macro", Tag::Macro),
    ("Script", Tag::Script),
    ("Repeat", Tag::Repeat),
];

/// Upper and lower case do not matter.
pub fn find(name: &str) -> Option<Tag> {
    TAGS.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, tag)| *tag)
}

/// What the tags about the run show.
#[derive(Clone, Copy, Debug, Default)]
pub struct RunInfo<'a> {
    pub started: Option<DateTime<FixedOffset>>,
    pub elapsed_seconds: f64,
    pub macro_name: &'a str,
    pub script: &'a str,
    pub repeat: u64,
}

const CLOCK: &str = "h:mm tt";

impl Tag {
    pub fn value(self, env: &impl Env) -> Result<Value, String> {
        let now = || env.local_time(None).ok_or("The time is not available.");
        let show = |format: &str| Ok(Value::Text(format_time(&now()?, format).into()));
        let number = |n: u32| Ok(Value::Num(f64::from(n)));
        match self {
            Tag::Time => show(CLOCK),
            Tag::Time24 => show("HH:mm"),
            Tag::Date => show("yyyy-MM-dd"),
            Tag::LongDate => show("MMMM d, yyyy"),
            Tag::Weekday => show("dddd"),
            Tag::FileTime => show("yyyy-MM-dd_HH-mm-ss"),
            Tag::Year => Ok(Value::Num(f64::from(now()?.year()))),
            Tag::Month => number(now()?.month()),
            Tag::Day => number(now()?.day()),
            Tag::Hour => number(now()?.hour()),
            Tag::Minute => number(now()?.minute()),
            Tag::Second => number(now()?.second()),
            Tag::Timestamp => Ok(Value::Num(now()?.timestamp() as f64)),
            Tag::StartTime => Ok(Value::Text(env.run_info().started.map(|t| format_time(&t, CLOCK)).unwrap_or_default().into())),
            Tag::Elapsed => Ok(Value::Text(duration(env.run_info().elapsed_seconds).into())),
            Tag::ElapsedSeconds => Ok(Value::Num(env.run_info().elapsed_seconds.floor())),
            Tag::Macro => Ok(env.run_info().macro_name.into()),
            Tag::Script => Ok(env.run_info().script.into()),
            Tag::Repeat => Ok(Value::Num(env.run_info().repeat as f64)),
        }
    }
}

pub fn local_time(at: Option<f64>) -> Option<DateTime<FixedOffset>> {
    let Some(at) = at else { return Some(Local::now().fixed_offset()) };
    // Four digits for the year are enough.
    (0.0..253_402_214_400.0).contains(&at).then(|| Local.timestamp_opt(at.floor() as i64, 0).single())?.map(|t| t.fixed_offset())
}

/// "1d 2h 3m 4s", without the parts that are 0.
pub fn duration(seconds: f64) -> String {
    let total = seconds.abs().floor();
    let part = |size: f64, limit: f64| ((total / size).floor() % limit) as u64;
    let days = (total / 86_400.0).floor();
    let mut out = Vec::new();
    if days > 0.0 {
        out.push(format!("{days}d"));
    }
    for (n, unit) in [(part(3600.0, 24.0), 'h'), (part(60.0, 60.0), 'm'), (part(1.0, 60.0), 's')] {
        if n > 0 {
            out.push(format!("{n}{unit}"));
        }
    }
    if out.is_empty() {
        return "0s".into();
    }
    format!("{}{}", if seconds < 0.0 { "-" } else { "" }, out.join(" "))
}

/// `yyyy-MM-dd HH:mm:ss`, `h:mm tt`, `dddd, MMMM d`. Text in single quotes stays as it is.
pub fn format_time(time: &DateTime<FixedOffset>, format: &str) -> String {
    let mut out = String::new();
    let mut rest = format;
    while let Some(c) = rest.chars().next() {
        if let Some((quoted, after)) = rest.strip_prefix('\'').and_then(|r| r.split_once('\'')) {
            out.push_str(quoted);
            rest = after;
            continue;
        }
        let same = rest.len() - rest.trim_start_matches(c).len();
        let count = same / c.len_utf8();
        let half = time.hour12();
        let named = |f: &str| time.format(f).to_string();
        let digits = |n: u32| if count == 1 { n.to_string() } else { format!("{n:02}") };
        match (c, count) {
            ('y', 4) => out.push_str(&format!("{:04}", time.year())),
            ('y', 2) => out.push_str(&format!("{:02}", time.year() % 100)),
            ('M', 4) => out.push_str(&named("%B")),
            ('M', 3) => out.push_str(&named("%b")),
            ('M', 1 | 2) => out.push_str(&digits(time.month())),
            ('d', 4) => out.push_str(&named("%A")),
            ('d', 3) => out.push_str(&named("%a")),
            ('d', 1 | 2) => out.push_str(&digits(time.day())),
            ('H', 1 | 2) => out.push_str(&digits(time.hour())),
            ('h', 1 | 2) => out.push_str(&digits(half.1)),
            ('m', 1 | 2) => out.push_str(&digits(time.minute())),
            ('s', 1 | 2) => out.push_str(&digits(time.second())),
            ('t', 2) => out.push_str(if half.0 { "PM" } else { "AM" }),
            _ => out.push_str(&rest[..same]),
        }
        rest = &rest[same..];
    }
    out
}

#[derive(Clone, Debug)]
pub enum Part {
    Text(String),
    /// An expression and its source.
    Tag(String, Expr),
}

/// Position of the `}` that ends a tag. Those in quotes do not count.
fn end_of_tag(chars: &[char]) -> Option<usize> {
    // Longer expressions are not valid anyway.
    let chars = &chars[..chars.len().min(MAX_LENGTH + 1)];
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '}' => return Some(i),
            quote @ ('"' | '\'') => {
                i += 1;
                while *chars.get(i)? != quote {
                    i += if chars[i] == '\\' { 2 } else { 1 };
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Splits a text at its tags. `known` tells which variables exist.
pub fn split(text: &str, known: impl Fn(&str) -> bool) -> Vec<Part> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut plain = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '$' && chars.get(i + 1) == Some(&'{') {
            let inner = end_of_tag(&chars[i + 2..]).map(|end| &chars[i + 2..i + 2 + end]);
            if let Some((source, expr)) = inner.and_then(|inner| {
                let source: String = inner.iter().collect();
                let mut expr = Expr::parse(&source).ok()?;
                let mut valid = true;
                expr.each_var(&mut |name, _| valid &= known(name) || find(name).is_some());
                valid.then_some((source, expr))
            }) {
                if !plain.is_empty() {
                    out.push(Part::Text(std::mem::take(&mut plain)));
                }
                i += 3 + inner.map_or(0, <[char]>::len);
                out.push(Part::Tag(source, expr));
                continue;
            }
        }
        plain.push(chars[i]);
        i += 1;
    }
    if !plain.is_empty() {
        out.push(Part::Text(plain));
    }
    out
}

/// The expression for a text with tags, or `None` if it has none.
pub fn template(text: &str, slot: impl Fn(&str) -> Slot) -> Option<Expr> {
    if !text.contains("${") {
        return None;
    }
    let parts = split(text, |name| slot(name) != Slot::Unknown);
    if !parts.iter().any(|p| matches!(p, Part::Tag(..))) {
        return None;
    }
    let parts = parts.into_iter().map(|part| match part {
        Part::Text(t) => Expr::Value(Value::Text(t.into())),
        Part::Tag(_, mut expr) => {
            expr.each_var(&mut |name, s| *s = slot(name));
            expr
        }
    });
    Some(Expr::Join(parts.collect()))
}

/// Whether a text has at least one valid tag.
pub fn has_tags(text: &str, known: impl Fn(&str) -> bool) -> bool {
    text.contains("${") && split(text, known).iter().any(|p| matches!(p, Part::Tag(..)))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct At(DateTime<FixedOffset>);
    impl Env for At {
        fn get(&self, slot: Slot) -> Option<Value> {
            (slot == Slot::Local(0)).then(|| Value::from("it's {ok}"))
        }
        fn random(&mut self) -> f64 {
            0.0
        }
        fn local_time(&self, at: Option<f64>) -> Option<DateTime<FixedOffset>> {
            at.map_or(Some(self.0), |s| self.0.timezone().timestamp_opt(s as i64, 0).single())
        }
        fn run_info(&self) -> RunInfo<'_> {
            RunInfo { started: Some(self.0 - chrono::Duration::seconds(3725)), elapsed_seconds: 3725.9, macro_name: "Farm", script: "Main", repeat: 4 }
        }
    }

    fn show_at(time: &str, text: &str) -> String {
        let slot = |name: &str| if name == "x" { Slot::Local(0) } else { find(name).map_or(Slot::Unknown, Slot::Tag) };
        let mut env = At(DateTime::parse_from_rfc3339(time).unwrap());
        template(text, slot).map_or(text.into(), |e| e.eval(&mut env).unwrap_or_else(|e| Value::from(&*format!("! {e}"))).to_text().into_owned())
    }
    fn show(text: &str) -> String {
        show_at("2026-12-09T15:46:03-08:00", text)
    }

    #[test]
    fn built_in_values() {
        assert_eq!(show("Started macro at ${Time}"), "Started macro at 3:46 PM");
        assert_eq!(show("${time}|${Time24}|${Date}|${LongDate}|${Weekday}|${FileTime}"), "3:46 PM|15:46|2026-12-09|December 9, 2026|Wednesday|2026-12-09_15-46-03");
        assert_eq!(show("${Year} ${Month} ${Day} ${Hour} ${Minute} ${Second} ${Timestamp}"), "2026 12 9 15 46 3 1796859963");
        assert_eq!(show("${Macro}/${Script} #${Repeat} ${StartTime} ${Elapsed} ${ElapsedSeconds}"), "Farm/Main #4 2:43 PM 1h 2m 5s 3725");
        assert_eq!(show_at("2026-01-02T00:05:00Z", "${Time} ${Time24}"), "12:05 AM 00:05");
        assert_eq!(show_at("2026-01-02T12:00:00Z", "${Time}"), "12:00 PM");
    }

    #[test]
    fn other_text_stays() {
        for text in ["$", "${", "${}", "${Tmie}", "$ {Time}", "${Time", "${y}", "${it's}", "`${HOME}/bin`", "{Time}", "${a b}", "€${ünknown}"] {
            assert_eq!(show(text), text);
        }
        // Money, a Windows path, braces and quotes in a tag, and a tag inside something else
        assert_eq!(show("$${1 + 1}"), "$2");
        assert_eq!(show("C:\\logs\\${Date}.txt"), "C:\\logs\\2026-12-09.txt");
        assert_eq!(show("${replace(x, \"}\", '\\'')}"), "it's {ok'");
        assert_eq!(show("${foo ${Year}}"), "${foo 2026}");
        assert_eq!(show("${\"${\"}Time}"), "${Time}");
        assert_eq!(show("${1/0}"), "! Division by zero.");
        // Many unfinished tags must not take long.
        let many = "${'".repeat(30_000);
        assert_eq!(show(&many), many);
    }

    #[test]
    fn text_functions() {
        for (source, want) in [
            ("upper('aß') + lower('ÄB') + capitalize('élan vital') + trim('  x ')", "ASSäbÉlan vitalx"),
            ("replace('a-b-c', '-', '+') + replace('abc', '', 'x')", "a+b+cabc"),
            ("substring('hello', 1, 3) + '|' + substring('hello', -2) + '|' + substring('hello', 9, 2) + '|' + substring('hello', 2, -1)", "ell|lo||"),
            ("substring('a😀b', 0, 2) + substring('a😀b', 2)", "ab"),
            ("find('a😀b', 'b') + ',' + find('abc', 'x') + ',' + count('banana', 'an') + ',' + count('a', '')", "3,-1,2,0"),
            ("starts_with('abc', 'ab') + ',' + ends_with('abc', 'ab')", "true,false"),
            ("before('user@example.com', '@') + ',' + after('user@example.com', '@') + ',' + before('a', '.') + ',' + after('a', '.')", "user,example.com,a,"),
            ("split('a,b,c', ',', 1) + split('a,b,c', ',', -1) + split('a,b', ',', 7) + split('ab', '', 0)", "bcab"),
            ("repeat('ab', 3) + repeat('x', -1) + repeat('', 1000000000000)", "ababab"),
            ("pad(7, 3, '0') + ',' + pad('abcd', 3) + ',' + pad('x', 3) + ',' + pad(5, 3, '')", "007,abcd,  x,5"),
            ("fixed(3.14159, 2) + ',' + fixed(2, 1) + ',' + fixed(-0.001, 2) + ',' + fixed(1234.5, 0)", "3.14,2.0,0.00,1234"),
            ("if(1 < 2, 'yes', 1 / 0) + if('', 1, 'no')", "yesno"),
            ("duration(0) + ',' + duration(59.9) + ',' + duration(3600) + ',' + duration(93784) + ',' + duration(-61)", "0s,59s,1h,1d 2h 3m 4s,-1m 1s"),
            ("format_time(\"dddd 'the' d, MMM yy h:m:s tt\")", "Wednesday the 9, Dec 26 3:46:3 PM"),
            ("format_time('HH:mm', Timestamp + 3600) + format_time('ddd dd M', 0)", "16:46Wed 31 12"),
        ] {
            assert_eq!(show(&format!("${{{source}}}")), want, "{source}");
        }
        assert!(show("${repeat('abc', 100000000000000000)}").contains("too long"));
        assert!(show("${replace(repeat('a', 4000000), 'a', repeat('b', 4000000))}").contains("too long"));
        assert!(show("${pad('', 100000000000000000)}").contains("too long"));
        assert_eq!((local_time(Some(-1.0)), local_time(Some(f64::MAX)), local_time(Some(f64::NAN))), (None, None, None));
        assert!(local_time(Some(1e9)).is_some());
    }
}
