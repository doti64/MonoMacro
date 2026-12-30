# Text

## Tags

A text can contain tags, which are filled in when the step runs:
`Started macro at ${Time}` becomes `Started macro at 3:46 PM`. They work in all text
fields: messages, text to type, paths, addresses, file contents, log messages. The
button `${ }` next to a field lists them and shows a preview.

The editor suggests variables, tags and functions as soon as you type `${`. Choose with the
arrow keys and press Enter or Tab, or click one. The closing `}` is added for you. Esc hides
the list.

| Tag | Example |
| --- | --- |
| `${Time}`, `${Time24}` | 3:46 PM, 15:46 |
| `${Date}`, `${LongDate}`, `${Weekday}` | 2026-12-09, December 9, 2026, Wednesday |
| `${Year}` `${Month}` `${Day}` `${Hour}` `${Minute}` `${Second}` | Numbers |
| `${FileTime}` | 2026-12-09_15-46-03, for file names, which cannot contain `:` |
| `${Timestamp}` | Seconds since 1970. In Discord, `<t:${Timestamp}:R>` shows "2 minutes ago" |
| `${StartTime}` | When the macro was started |
| `${Elapsed}`, `${ElapsedSeconds}` | How long it has been running without pauses: 1h 5m 12s, 3912 |
| `${Macro}`, `${Script}` | Names of the macro and of the script with this step |
| `${Repeat}` | Which repeat of the macro this is, starting with 1 |

- A tag can hold any expression: a variable `${count}`, a calculation
  `${count * 2}` or a function `${upper(name)}`.
- The names above also work in `f(x)` expressions, without `${}`. Upper and lower case
  do not matter. A variable with exactly the same name is used instead.
- What is no valid tag stays as it is, such as `${HOME}` in a shell script. The editor
  points this out. `${"${"}Time}` gives the text `${Time}`.
- If a tag cannot be calculated, for example because it divides by zero, the step fails.
- Tags are inserted as they are. Use `${quote(name)}` without extra quotes in JSON and
  `${encode(name)}` in addresses.

## Functions

| Function | Result |
| --- | --- |
| `upper(text)`, `lower(text)`, `capitalize(text)` | HELLO, hello, Hello |
| `trim(text)` | Without spaces and line breaks at both ends |
| `replace(text, old, new)` | With all places replaced |
| `substring(text, start, length)` | A part. The first character is 0, a negative start counts from the end, without a length it goes to the end |
| `before(text, part)`, `after(text, part)` | What is before or after the first place. If the part is missing: the whole text, or an empty one |
| `split(text, separator, index)` | One piece. The first is 0, the last is -1; empty if there is none |
| `find(text, part)` | Position of the first place, or -1 |
| `count(text, part)` | How often the part occurs |
| `starts_with(text, part)`, `ends_with(text, part)` | true or false, like `contains(text, part)` |
| `repeat(text, times)` | The text several times |
| `pad(text, length, fill)` | Filled up on the left: `pad(7, 3, "0")` is 007 |
| `fixed(x, decimals)` | A number with this many decimals: `fixed(2, 2)` is 2.00 |
| `if(condition, then, else)` | One of two values. Only that one is calculated |
| `duration(seconds)` | 1h 5m 12s |
| `color_match(a, b, tolerance)` | Whether two [colors](COLOR.md) such as `#00ff00` are alike. The tolerance is in percent, 10 if it is missing |
| `task_running(name)`, `tasks_running()` | Whether a [task](TASKS.md) with this name is running, and how many are |
| `format_time(format, timestamp)` | Date and time in your own format, now or at a timestamp |

Formats: `yyyy` `yy`, `MMMM` December, `MMM` Dec, `MM` `M`, `dddd` Wednesday, `ddd` Wed,
`dd` `d`, `HH` `H` (24 hours), `hh` `h` (12 hours), `mm` `m`, `ss` `s`, `tt` AM or PM.
Text in single quotes stays: `format_time("d 'of' MMMM")` is 9 of December.
