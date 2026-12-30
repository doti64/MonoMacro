# Color

| Step | What it does |
| --- | --- |
| Find color | Gives a point on the screen that has the color, for example to click it |
| Wait for color | Waits until a color appears or disappears |
| Measure color | Gives how much of an area has the color, for example how full a health bar is |
| Get pixel color | Reads the color at a position or under the mouse |

An If or Loop step can also check a single pixel. That is the fastest way if the position
never changes. For things with several colors or a pattern, use
[recognition](RECOGNITION.md).

## Choosing a color

Color fields have a normal color picker and a pipette. The pipette moves MonoMacro out of the
way and shows a magnifier next to the mouse: click to pick, Esc or right-click cancels. The
click does not reach the program below. The same button fills in the positions of mouse
steps, "Get pixel color" and pixel conditions.

**Tolerance** is how far red, green and blue may each be off, in percent. 0 accepts only the
exact color. Start with 10. Raise it if shading or a see-through background changes the
color, and lower it if other things are found.

## Finding a point

Pixels of the color that touch each other, also across corners, are one spot. The point is
the pixel of the spot that is nearest to the middle of the box around it, so it always has the
color itself, even on a ring or around a label.

- **Smallest spot** ignores spots with fewer pixels. This is the best protection against stray
  pixels of a similar color. The log shows how many pixels the chosen spot has.
- Without a match the point is 0, 0. Check "Store whether it was found in" with an If step
  before clicking.
- Coordinates fit the mouse steps, also for regions and other monitors.
- A small region is faster and finds fewer wrong things. "Select on screen" draws it.

"Wait for color" checks again and again and fails after "Wait at most". Choose "Continue with
the next step" under "If it fails" to go on without the color.

`color_match(pixel, "#00ff00", 10)` compares two colors in an expression. The tolerance can be
left out and is 10 then.

## Privacy and limits

- The steps look at the screen when they run and keep only colors, positions and numbers. No
  picture is stored.
- **Dry runs read the real screen**, like pixel conditions, so you can test the settings
  without any click.
- While the lock screen or an administrator prompt covers the desktop, the steps wait.
- Games in exclusive full screen may appear black or minimize when you pick a color. Use
  borderless or windowed mode.
- Night light and similar filters do not change the colors that are read. HDR can.
