# MonoMacro

Desktop automation for Windows: record what you do, or build a macro from steps, and let it
run on its own. It works on your computer and needs no account.

![The MonoMacro editor](MonoMacro%20V2/docs/images/editor.png)

## Download

**[Get the latest installer](https://github.com/doti64/MonoMacro/releases/latest)** and open it.

- For 64-bit Windows. It installs for your user account only.
- The installer is not signed, so Windows may show "Windows protected your PC". If you trust
  it, click **More info** > **Run anyway**.

New here? The **[guide](MonoMacro%20V2/docs/GUIDE.md)** takes you from your first macro to the
advanced features.

## What it can do

| | |
| --- | --- |
| **Record and edit** | Record mouse and keyboard, then change every step. Work in a timeline or on a canvas |
| **Decide and repeat** | If, loops, variables, scripts and your own reusable steps |
| **Do several things at once** | [Tasks](MonoMacro%20V2/docs/TASKS.md), for example one that farms and one that watches your health |
| **See the screen** | [Find colors](MonoMacro%20V2/docs/COLOR.md), or [teach it](MonoMacro%20V2/docs/GUIDE.md#image-recognition) what a button or icon looks like |
| **Work with files and the web** | [Files, web requests](MonoMacro%20V2/docs/FILES_AND_NETWORK.md) and [Discord messages](MonoMacro%20V2/docs/SCREEN_AND_DISCORD.md) |
| **Read memory** | Optional and read-only: [react to values](MonoMacro%20V2/docs/GUIDE.md#memory) inside programs that you approve |
| **Find mistakes** | Dry runs without real input, breakpoints and a run log |

Macros can only use the folders, sites and programs that you allow in the settings. A macro
that you import cannot give itself access. Still, only run macros from people you trust: they
can click and type anything.

Some online games forbid automation or tools that read their memory, and may ban your account.
Check the rules first.

## Keys to remember

| Key | |
| --- | --- |
| **F8** | Stop, from anywhere |
| **F9** | Run the macro that is open in the editor |
| **F7** | Pause or continue |

## For developers

MonoMacro is written in Rust, with an interface in React and [Tauri](https://tauri.app). How to
build it and where things are: [MonoMacro V2/README.md](MonoMacro%20V2/README.md). The folder
`MonoMacro` contains the old version 1.
