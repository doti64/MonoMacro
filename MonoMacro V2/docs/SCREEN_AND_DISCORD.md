# Screen and Discord

## Images

Images are values of the variable type `image`. Capture, resize and open steps
store them, other steps use them by the name of the variable, and scripts and custom
operations can take and return them. Copies share their pixels.

- An image lives until its variable gets another value or goes out of scope. It is
  never written to a macro file; image variables always start empty.
- In expressions, an image is true if there is one, `a == b` compares the pixels
  and text shows the size. Images cannot be turned into numbers or text variables.
- One image can have up to 64 megapixels (256 MB in memory).

## Capturing

Only the step "Capture screen" takes pictures, at the moment it runs. [Color
steps](COLOR.md) look at the screen too, but keep no picture. Nothing is
captured in the editor, in dry runs (they pass on an empty image of the same size) or
in the background.

- Regions use the coordinates of the mouse steps. Parts that no monitor shows are
  black. The mouse pointer is not included.
- "Select on screen" in the editor fills in a region from a box drawn on the dimmed
  screen. It takes no picture. For the recognition steps the box counts from the
  corner of the image, so the button only appears if exactly one "Capture screen" step
  with fixed values stores that image and no other step sets or changes it.
- Monitor 1 is the main monitor, the others follow from left to right.
- While the lock screen or an administrator prompt covers the desktop, the step waits.
  It waits up to five seconds for a monitor that is missing.
- Windows shows protected content, such as some videos, in black.

Files are saved as PNG, JPEG, WebP (lossless) or BMP, under the rules for folders in
[FILES_AND_NETWORK.md](FILES_AND_NETWORK.md).

## Webhooks

Whoever knows the address of a webhook can post with it. Settings > Discord webhooks
stores addresses in `webhooks.json` in the data folder, encrypted by Windows (DPAPI)
for the current account.

- Macros contain a random id. On another computer the step asks for a webhook again.
- The interface can add, replace and remove addresses, but not read them.
- Only `https://discord.com/api/webhooks/…` (also `ptb.`, `canary.` and
  `discordapp.com`) is accepted. Redirects are not followed. Discord does not have to be
  in the list of allowed sites.
- Errors never contain the address. If one is typed into another step, its secret part
  is hidden on cards, in the log and in the debugger. The macro itself still contains it.
- Programs that run under the same Windows account can decrypt the addresses.

## Messages

A message can have text, up to 10 embeds (one with the form, several as JSON) and up to
10 images and files together. Images are attached as `image1.png`, `image2.png`… Files
need read access to their folder. Mentions notify nobody unless the step allows it.

- **Rate limits:** the step waits as long as Discord asks for, up to ten minutes at a
  time and ten times per message, and waits in advance when Discord announces that a
  limit is reached. These waits do not count as retries.
- **Retries** follow only if the message certainly did not arrive: no connection, or
  status 503. After a time limit it may have been posted, so it is not sent again.
- **Unknown webhooks** are not tried again for a minute, because Discord blocks
  computers that keep doing so.
- Dry runs check the message, webhook and file permissions, and send nothing.
