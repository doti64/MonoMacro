# Memory

Optional steps that read values from the memory of other programs, for example to debug your
own application. They are off until you turn them on, and **they can only read**.

| Step | What it does |
| --- | --- |
| Select process | Opens a running application that you approved and gives it a name for the other steps |
| Read memory value | Reads a value and compares it with the last time |
| Start memory monitor | Watches a value in the background while the macro goes on |
| Wait for memory change | Gives the next change that a monitor has noticed, or waits for one |
| Stop memory monitor | Ends one monitor or all of them |

## Permissions

Both are needed, under Settings > Memory access:

1. **Let macros read memory** turns the steps on. While it is off, the library hides them and
   macros that contain them fail with a message.
2. **Approve application** allows a single program file. There is no way to allow all of them.

- Neither is part of a macro, so an imported macro cannot bring its own permissions. "Allow all
  files" and "Allow all networks" do not include memory.
- The full path of the running program is compared with the approved file before its memory is
  opened. Another program with the same name is refused. A program that replaces the approved
  file is not noticed, so be careful with folders that other people can write to.
- Only processes of your own Windows session can be selected, and never MonoMacro itself.
- A run keeps the permissions it started with. Stop the macro to end its access.
- Memory can contain passwords and private messages. Do not approve browsers, password managers
  or messengers. A macro that may also use the network could send away what it reads.
- Some online games forbid tools that read their memory and may ban your account.

Windows does not let MonoMacro read protected programs and those that run as administrator. The
step then fails. MonoMacro does not try to get around this.

## Addresses

| Form | Meaning |
| --- | --- |
| `game.exe+0x1A2B` | Counts from the start of a program file (.exe or .dll) that the process has loaded. Fits again after a restart, but often not after an update |
| `0x7FF612345678` | Only valid until the program ends |

Numbers without `0x` are decimal. To calculate an address, click **f(x)**. Pointers are texts,
so turn them into numbers first: `number(player) + 16`.

## Data types

Whole numbers with 1, 2, 4 or 8 bytes with or without minus, `float`, `double`, `boolean`,
`pointer` (4 bytes in 32-bit programs, otherwise 8), text in UTF-8 or UTF-16, and raw bytes
such as `4D 5A 90`.

- Texts end at the first zero, or after "Most bytes".
- Whole numbers above 9007199254740992 are stored as text, so that a text variable keeps all
  digits. Number variables round them.
- A `float` or `double` that is infinite or no number makes the step fail. The address or the
  type is probably wrong.

## Results

Every result goes to a variable, so that If steps, expressions and custom operations can use it.

| Result | Meaning |
| --- | --- |
| Value, previous value | The type of the variable should fit. A text variable takes everything |
| Changed | true or false |
| Difference | New value minus previous value, for numbers |
| All details | JSON, see below |

```json
{ "value": 75, "previous": 100, "changed": true, "difference": -25,
  "type": "int32", "address": "0x7FF612345678", "process": "game.exe" }
```

`json(details, "difference") < 0` works in a condition. "Wait for memory change" adds `missed`,
the number of changes that were dropped because too many were waiting.

"Read memory value" compares with the last read of the same address and type in this run, also
if another task did it. The first time, the previous value is the value itself.

## Monitors

A monitor checks its value every 10 ms or slower and keeps up to 1000 changes until "Wait for
memory change" collects them, one at a time. A value that changes and changes back between two
checks is not noticed. Start the monitor before a loop, not inside, because starting it again
drops what was collected.

"Wait for memory change" fails after "Wait at most", when the monitor is stopped and when the
program ends. Set "If it fails" to "Continue" to go on, and check "changed". Changes from before
the program ended are still given first.

All monitors end with the run, also when it fails or is stopped, and the processes are closed.

## Dry runs and the log

Dry runs read the real memory, because that changes nothing. The log shows numbers, but only the
length of texts and bytes. Steps like "Log message" show whatever you put into them.

## Limits

| | |
| --- | --- |
| One value | 4096 bytes |
| Selected processes and monitors | 32 each |
| Values to compare with | 4096 per process, then it starts anew |

There is no search for values and no list of pointers to follow.

## How it works

`crates/core/src/modules/memory.rs` describes the steps and checks what can be checked without a
process. `crates/memory` carries them out; the engine only passes the step on and stores the
results, as for all modules.

| File | Task |
| --- | --- |
| `sys.rs` | The only file with calls to Windows. Opens processes with the rights to query and read, nothing else |
| `process.rs` | `Gate` checks the permissions and is the only source of a `Process`. A `Process` can locate and read |
| `data.rs` | Turns bytes into values |
| `monitor.rs` | Background checks |
| `lib.rs` | Steps, results and what a run has open |

To add a feature, such as following pointers, listing modules or searching, build it on
`Process`. It then only works for approved applications and cannot write. A test in `sys.rs`
fails if a function or right that could change another process appears in the crate, or if
another file calls Windows. Guard pages are left alone, because even reading them would change
the program.
