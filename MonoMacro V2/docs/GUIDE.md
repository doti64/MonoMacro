# Guide

- [Your first macro](#your-first-macro)
- [Words you will see](#words-you-will-see)
- [Which feature do I need?](#which-feature-do-i-need)
- [Colors](#colors)
- [Image recognition](#image-recognition)
- [Memory](#memory)
- [When something does not work](#when-something-does-not-work)

## Your first macro

1. Click **New macro**, give it a name and open it.
2. Click **Record**, do something with mouse and keyboard, and press **F8**. Every action is now a
   step in the timeline.
3. Click a step to change it on the right, in the inspector. More steps are in the action library
   on the left: click one to add it to the end.
4. Click **Dry run**. The log at the bottom shows what would happen, without real clicks and keys.
5. Click **Run**, or press **F9** while the window you want to control is in front.

**F8 stops everything, always.** Try it once before you need it.

To repeat the whole macro, click **Macro settings** on the left and change "Whole-macro repeats".
0 repeats until you stop it.

## Words you will see

| Word | Meaning |
| --- | --- |
| **Step** | One action, such as "Click" or "Wait" |
| **Variable** | A box with a name that keeps a value, such as `count`. Steps can store results in it. "+ New local variable…" in the list creates one |
| **f(x)** | Next to a setting: calculates it instead of using a fixed value. Click it and type `x + 10` |
| **`${ }`** | Puts a value into a text: `Found ${count} coins`. Type `${` to get suggestions. More in [TEXT.md](TEXT.md) |
| **If condition** | Does one thing or another. To compare variables, choose **Variable** and type `count > 0` |
| **Then / Else / Body** | The places inside an If or Loop. Click "Add step to this branch" first, then the step in the library |
| **Custom operation** | Your own step made of other steps |
| **Task** | Something that runs beside the rest of the macro, see [TASKS.md](TASKS.md) |

## Which feature do I need?

Take the first one that works for you. They get harder from top to bottom.

| You want to react to… | Use |
| --- | --- |
| Something that is always at the same place | A click there, or an If with **Pixel** |
| Something with a clear color, or how full a bar is | [Colors](#colors) |
| A button, icon or picture that moves around | [Image recognition](#image-recognition) |
| A number that is only inside the program | [Memory](#memory) |

For the health bar of a game, colors are nearly always easier than memory.

## Colors

**Wait for color** waits until a color appears and tells you where. **Measure color** tells how
much of an area has a color: draw the area around a health bar and it gives you how full the bar
is. The pipette next to a color picks it from your screen, and "Select on screen" lets you draw
the area.

Dry runs really look at the screen, so you can test it safely.
The examples `click-color` and `farm-and-watch` show both. More in [COLOR.md](COLOR.md).

## Image recognition

You show MonoMacro a few pictures of a thing, it learns what the thing looks like, and then finds
it anywhere on the screen. What it learned is called a **model** and is saved in a file. It learns
on your computer in seconds, and nothing is sent anywhere.

You need **two macros**: one that teaches, which you run now and then, and one that uses the
model, which you run as often as you like.

### Before you start

Create the folder `C:\MonoMacro\Models`. Then open **Settings** > **File access**, click **Add
folder…**, choose it and change its access to **Full**.

### Macro 1: teach it a button

![The macro that teaches a button](images/teach.png)

Add these steps in this order:

| | Step | Settings |
| --- | --- | --- |
| 1 | Create recognition model | Model name `main` |
| 2 | Log message | `Show the button now` |
| 3 | Wait | 3000 ms |
| 4 | Capture screen | Area: One monitor, 1. Store image in: a new variable `shot` |
| 5 | **Add training image** | Image `shot`, "An object", label `button`, object position "Part of the image" |
| 6 | Log message | `Hide the button now` |
| 7 | Wait | 5000 ms |
| 8 | Capture screen | The same monitor. Store image in: a new variable `empty` |
| 9 | **Add training image** | Image `empty`, "Only background" |
| 10 | Train recognition model | |
| 11 | Save recognition model | Save as `C:\MonoMacro\Models\button.mmvision`, and turn on "Replace existing file" |

In step 5, bring the button on the screen and click **Select on screen**. Draw a box closely around
the button. It must be at the same place when you run the macro, because the box is a fixed position.

Now click **Run** (a dry run does not learn). Show the button when the log says so, and hide it
when the log says so. At the end, the log says "Saved".

You will see the warning that the button is only in 1 image. That is fine for a first try.

> The file contains your screenshots. Do not share it if they show anything private, or turn off
> "Include training images" when you save.

### Macro 2: find it and click it

| | Step | Settings |
| --- | --- | --- |
| 1 | Open recognition model | Path `C:\MonoMacro\Models\button.mmvision` |
| 2 | Capture screen | Area: One monitor, 1. Store image in: a new variable `shot` |
| 3 | **Recognize objects** | Image `shot`, lowest confidence 90 %. Store number in: `found`. Store its center X in: `x`. Store its center Y in: `y` |
| 4 | If condition | **Variable**, `found > 0` |
| | Then: Click | Turn on "Move cursor to position first". Click **f(x)** at X position and type `x`, the same at Y position with `y` |
| | Else: Log message | `Not found` |

**Try it without clicking first:** turn off the Click step with its power button and run the macro.
The log shows what was found and where, such as `button 99% at (1421, 59)`. If that is right, turn
the step on again. A dry run does not help here, because it sees an empty screen.

To wait until the button appears, put steps 2 to 4 into a Loop that repeats forever, with a delay
of 500 ms, and add **Exit loop** after the Click. Open the model only once, before the loop.

### Making it better

| Problem | What helps |
| --- | --- |
| It finds things that are not there | More "Only background" images. This matters most. Or raise the lowest confidence |
| It misses the button | Add another training image that looks like the situation in which it was missed |
| It is slow | Search only a part of the image |
| The click lands in the wrong place | Capture "One monitor, 1". If you capture a region, enter its left and top under "Add to X" and "Add to Y" |

Every pair of steps 4 and 5 (or 8 and 9) adds one more image. Use a new variable for each capture.
Ten or more pictures from different situations are much better than one.

It only finds things that look **nearly the same** every time, such as icons, buttons and sprites
in 2D games. It cannot read text, does not find rotated things, and does not know what "a cat" is.

The ready-made examples do all this with less work: `teach-from-screen` adds one more picture each
time you run it, and `click-when-visible` waits for the object and clicks it. How to use them:
[examples](../examples/README.md). All details: [RECOGNITION.md](RECOGNITION.md).

## Memory

While a program is running, it keeps its values in memory: the health of your character, the
score, a text. Each value has an **address**, like a house number. If you know the address,
MonoMacro can read the value, even if it is not on the screen. It can never change it.

**The hard part is the address.** MonoMacro cannot search for it. You can get it from:

- **your own program**, if you are a developer: print the address, or look it up in a debugger
- **notes** that somebody made for exactly the same version of the program
- **a memory scanner**, a separate tool that searches for a value while you change it

Only use this with programs where it is allowed. Online games often forbid it and may ban you.

### Turn it on

1. Open **Settings** > **Memory access** and turn on "Let macros read memory".
2. Click **Approve application…** and choose the .exe file of the program.

Only approve programs without passwords or private messages, so no browsers or messengers.

### Try it with a number of your own

This works on every Windows computer. PowerShell plays the game, and you play the enemy.

1. Open **Windows PowerShell** from the start menu, not as administrator, and paste this:

   ```powershell
   $m = [Runtime.InteropServices.Marshal]
   $p = $m::AllocHGlobal(4); $m::WriteInt32($p, 100)
   '0x{0:X}' -f $p.ToInt64()
   ```

   It stores the number 100 and shows its address, such as `0x290DFD2A480`. Leave the window open.

2. In MonoMacro, approve this application:
   `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`

3. Create a macro with these steps:

   | | Step | Settings |
   | --- | --- | --- |
   | 1 | Select process | Application `powershell.exe`. If it runs several times: "Take the one started last" |
   | 2 | Read memory value | Your address, data type "Whole number, 4 bytes (int32)". Store value in: a new variable `health` |
   | 3 | Log message | `Health is ${health}` |
   | 4 | Start memory monitor | The same address and data type |
   | 5 | Loop | Fixed number of times, 3 |
   | | Body: Wait for memory change | Store value in: `health` |
   | | Body: Log message | `Health is now ${health}` |
   | | Body: If condition | **Variable**, `health < 30`. Then: Log message `Low health!` |

4. Click **Run**. The log shows `Health is 100`.
5. Go to the PowerShell window and hit yourself, three times with different numbers:

   ```powershell
   $m::WriteInt32($p, 20)
   ```

   Each time, the macro notices the change at once.

![The run log after three changes](images/memory.png)

In a real macro, replace "Low health!" with a step that presses the key for a potion.

### Which steps when

- **Read memory value** is for looking once, or now and then.
- **Start memory monitor** and **Wait for memory change** are for reacting to changes. Start the
  monitor before the loop, not inside.

### Picking the data type

| The value is… | Try |
| --- | --- |
| A normal number: health, ammo, score | Whole number, 4 bytes (int32) |
| A number with decimals: position, speed, sometimes health | Decimal number, 4 bytes (float) |
| Yes or no | true or false |
| A name or message | Text, UTF-16 or UTF-8 |

A wrong type gives nonsense such as 1120403456 instead of 100. That one is really a float.

### Addresses that stop working

Most addresses change each time the program starts. In the exercise above, you get a new one with
each window.

Addresses such as `game.exe+0x1A2B` count from the start of the program instead and also fit after
a restart, until the program is updated.

Some programs keep a **pointer** at such a place: a value that is itself the address of something
else. Read it with the type "pointer" into a text variable `player`. In the next step, click
**f(x)** next to the address and type `number(player) + 16`, if the value is 16 bytes further.

All details: [MEMORY.md](MEMORY.md). The example `read-memory` is a small test with the Windows
Character Map.

## When something does not work

The log at the bottom says which step failed and why. Common reasons:

| Message or problem | Reason |
| --- | --- |
| The clicks do nothing in a game | Many games need a longer "Hold time", 40 to 80 ms. Programs that run as administrator ignore MonoMacro |
| A file or folder is not allowed | Add the folder under Settings > File access. Saving over a file needs "Full" |
| Turn on memory access… | Settings > Memory access |
| … is not running | Start the program before the macro |
| … is running 2 times | Close one, or choose the newest or oldest in "Select process" |
| There is nothing to read at the address | The address is wrong or old. Most change with each start |

To look closer, click the small square on a step to set a **breakpoint** and click **Debug**. The
macro pauses there, and **F10** goes on one step at a time.

If a step may fail without harm, set "If it fails" to "Continue with the next step".

**Help** in the app explains the rest and lists all shortcuts.
