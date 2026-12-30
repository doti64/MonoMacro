# The `.mmacro` file format

A `.mmacro` file is JSON (UTF-8). MonoMacro 2 reads and writes the same format as
MonoMacro 1, so files can be exchanged in both directions. Files exist for
storage and exchange only: before a run, a macro is compiled into a compact
program (`crates/core/src/program.rs`), so the format has no influence on speed.

```json
{
  "format": "monomacro",
  "version": 2,
  "app": "MonoMacro 2.0.0",
  "exportedAt": "2026-01-31T12:00:00.000Z",
  "macro": { }
}
```

| Version | Content |
| --- | --- |
| 1 | One list of steps. Written whenever a macro needs nothing newer. |
| 2 | Adds `entry`, `scripts`, `operations`, `variables`, `assets`, computed parameters, expression conditions, image variables, tasks, and file, network, screen, color, Discord, recognition and memory steps. MonoMacro 1 reads such files, but does not know these steps and image variables. |

Files with a higher version are refused. Anything damaged that can be repaired is
repaired when a file is read, and reported to the user.

## Macro

| Field | Meaning |
| --- | --- |
| `id`, `name`, `description`, `icon`, `iconColor`, `tags`, `folderId`, `favorite` | Library entry |
| `createdAt`, `updatedAt` | ISO 8601 time |
| `settings` | `repeat` (0 = until stopped), `repeatDelayMs` |
| `actions`, `connections`, `groups` | Steps of the main script |
| `entry` | Name and variables of the main script (version 2) |
| `scripts`, `operations` | Further scripts and custom operations, each with its own `actions`, `connections` and `groups` (version 2) |
| `owner` (in `operations`) | `id` of the script that defines the custom operation. Without a valid one it is the main script |
| `keepInput` (in `scripts` and `operations`) | `true` if other tasks cannot use mouse and keyboard while it runs; otherwise missing |
| `variables` | Shared variables (version 2). Their `type` is `number`, `text`, `boolean` or `image`; images are never saved, so their `value` is empty |
| `assets` | Embedded files, base64 encoded; 2 MB each, 10 MB together (version 2) |
| `stats` | Run statistics |

## Step

| Field | Meaning |
| --- | --- |
| `id` | Unique in the macro |
| `type` | For example `mouse.click`, `key.press`, `flow.loop`, `script.call` |
| `params` | Parameters of that type, see `crates/core/src/actions.rs` and `modules.rs` |
| `bindings` | Parameters that are calculated: parameter → expression |
| `enabled`, `label`, `note` | As shown in the editor |
| `order` | Position in the timeline |
| `pos`, `collapsed`, `groupId` | Place on the canvas |

A call (`script.call`, `custom.run`) has the parameters `target` (`id` of the script),
`args` (`id` of an input → expression) and `results` (`id` of an output → variable). With
`task: true` it starts a [task](TASKS.md):

| Parameter | Values, the first one is used if it is missing |
| --- | --- |
| `taskName` | Empty: the name of the script |
| `taskAgain` | `leave`, `restart`, `another`: what happens if it is running already |
| `taskError` | `stop` the macro or `continue` without the task if it fails |
| `taskEnd` | `finish` or `stop` when the main script ends |

A connection leads from a port of one step to the next step:
`{ "id", "from", "fromPort", "to" }`. Ports are `out`, `body` and `done` for loops,
and `true` and `false` for conditions.
