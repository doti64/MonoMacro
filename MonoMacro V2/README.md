# MonoMacro 2

Desktop automation for Windows: record, build, debug and run macros. The engine,
input, recording and storage are written in Rust; the interface is a web page
shown by [Tauri](https://tauri.app).

How to use it: [docs/GUIDE.md](docs/GUIDE.md).

## Commands

Needs [Rust](https://rustup.rs) and Node.js.

| Command | Purpose |
| --- | --- |
| `npm install` | Once, to begin with |
| `npm run dev` | Start the app and reload it on changes |
| `npm run build` | App and installer in `target/release` |
| `npm test` | Tests of the interface and the engine |
| `npm run test:input` | Tests that send real input to Windows. Do not touch mouse and keyboard meanwhile |

## Where things are

| Folder | Content |
| --- | --- |
| `crates/core` | Engine, debugger, recorder logic, file format and library. No Windows code |
| `crates/modules` | Filesystem, networking, image, Discord and recognition steps, permissions and webhook storage |
| `crates/memory` | Optional read-only access to the memory of approved applications |
| `crates/vision` | Trainable object recognition. Independent of the rest of MonoMacro |
| `crates/win` | Input, screen, hooks, shortcuts and timing with the Windows API |
| `src-tauri` | The app: window, commands, runs, events for the interface |
| `examples` | Macros to import |
| `src` | The interface (React). `src/bridge.ts` connects it to the app |

Macros run on a thread of their own. They do not wait for the interface and go on
when it hangs, is reloaded or has to be restarted.

## Files and network

The steps are described in `crates/core/src/modules.rs` (engine) and
`src/core/actions/files.ts` and `network.ts` (editor); a test compares the two.
[docs/FILES_AND_NETWORK.md](docs/FILES_AND_NETWORK.md) explains permissions,
failures and limits.
[docs/SCREEN_AND_DISCORD.md](docs/SCREEN_AND_DISCORD.md) covers images, screen
capture and Discord webhooks.
[docs/COLOR.md](docs/COLOR.md) covers finding colors on the screen.
[docs/TASKS.md](docs/TASKS.md) explains tasks, which run at the same time as the main script.
[docs/TEXT.md](docs/TEXT.md) lists tags such as `${Time}` and the text functions.
[docs/MEMORY.md](docs/MEMORY.md) covers the optional memory steps and their permissions.
[docs/RECOGNITION.md](docs/RECOGNITION.md) covers recognition models: use, limits, file
format and how to add another recognition method.

## Data

The library is in `%APPDATA%\com.monomacro.desktop\data`. On the first start, the
library of MonoMacro 1 is copied; the original stays as it is. Set
`MONOMACRO_DATA_DIR` to use another folder.

`logs\monomacro.log` in that folder records when runs start and end, why they
failed, and memory use once per hour during a run. The file format is described in
[docs/FILE_FORMAT.md](docs/FILE_FORMAT.md).

The recorder ignores input made by programs. If you control the computer with a
remote tool that works this way, set `MONOMACRO_RECORD_INJECTED=1`.
