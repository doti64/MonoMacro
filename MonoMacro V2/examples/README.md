# Samples

Import the `.mmacro` files in the library.

`farm-and-watch` shows [tasks](../docs/TASKS.md): it farms while a separate task watches the
health bar and drinks a potion when it gets low. Set the positions, the color and the keys
for your game, and try it as a dry run first.

`click-color` uses [color steps](../docs/COLOR.md): it waits until a color appears, clicks it and
checks that it is gone. Pick the color of your button in both "Wait for color" steps with the
pipette, and try it as a dry run first.

`read-memory` shows the optional [memory steps](../docs/MEMORY.md) with the Windows Character Map.
Turn on memory access, approve `C:\Windows\System32\charmap.exe` and start it first.

The others use [recognition models](../docs/RECOGNITION.md).

| Macro | What it does |
| --- | --- |
| `recognition-demo` | Runs without preparation: learns coins, gems and hearts from drawn pictures and finds them in a new one |
| `teach-from-screen` | Learns an object that is visible on your main monitor, or the screen as background |
| `click-when-visible` | Waits up to 30 seconds for the object and clicks it |
| `click-all` | Clicks every visible object with a label |
| `alert-on-discord` | Runs until stopped and sends a screenshot to Discord when an object appears |
| `train-recognition` | Learns from folders with your own cut out images |
| `find-object` | Finds an object of that model in a part of the screen and logs where it is |

## Start with the demo

1. Copy the folder `recognition-demo` to `C:\MonoMacro\recognition-demo`, or change the
   variable `folder` in the macro to where it is.
2. Allow the folder under Settings > File access. Read access is enough.
3. Run the macro. The log ends with "Found 9 of 9 objects".

`labels.json` in that folder shows how to describe your own screenshots: file, label and
position of each object.

## Teach your own object

1. Create `C:\MonoMacro\Models` and allow full access to it.
2. In `teach-from-screen`, set `label` and the position and size of the object in pixels:
   `left`, `top`, `width`, `height`. Run it and show the object within 3 seconds.
3. Clear `label` and run it again while the object is **not** visible. This teaches the
   background and prevents most mistakes.
4. Repeat both with other situations until it is reliable.
5. Set the same label in `click-when-visible`, `click-all` or `alert-on-discord`.

The model file contains the screenshots, so do not share it if they show anything private.

**Before you let a macro click:** turn off the step "Click" and check the positions in the
log. A dry run does not help here, because it sees an empty screen.
`alert-on-discord` needs your webhook in the step "Send Discord message" and sends your whole
main monitor.
