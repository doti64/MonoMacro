# Files and network

## Permissions

Nothing is allowed until the user allows it under Settings. The lists are stored
in `settings.json`, not in macros, so an imported macro cannot bring its own
permissions. A run keeps the permissions it started with.

**Folders** have one of three levels, which include their subfolders:

| Level | Allows |
| --- | --- |
| Read only | Read, list, check and watch |
| Read and add files | Also create files and folders, append to files |
| Full | Also replace, move, rename and delete |

- If one allowed folder is inside another, the inner one decides.
- Paths have to be complete. `..`, device names (`NUL`, `\\.\`), alternate data
  streams and wildcards are refused.
- Links and short names are followed before the check, so a link inside an allowed
  folder does not lead out of it. Copying and listing leave links out; deleting a
  link leaves its target alone.
- Macros can neither use MonoMacro's own data folder, nor move or delete an allowed
  folder itself or anything that contains one.

- "Allow all files" gives full access to every file instead, whatever the list says.
  Only MonoMacro's own data folder stays off limits, so a macro cannot change its
  permissions, and the last rule above still applies.

**Sites** are `example.com` (ports 80 and 443), `*.example.com` (all subdomains),
`localhost:8080` or `localhost:*`. "Allow all networks" allows every site and device
and is stored as `*`. Every redirect is checked again. Custom
headers are not passed on to another server, and a redirect from https to http
is refused.

Both "allow all" options are off by default, ask before they are turned on, and count for
all macros, also imported ones.

These rules apply to the file and network steps. "Open file or URL" hands its
target to Windows and is not limited by them.

## Destructive steps

- "Write file", "Copy", "Move" and "Download" fail if the target exists, unless the
  step says to replace it. Folders are never replaced or merged.
- "Delete" uses the recycle bin and only takes empty folders, unless the step says
  otherwise. It fails on drives without a recycle bin instead of deleting for good.
- New and replaced files are written next to their target (`~*.mmtmp`) and then put
  in place, so there are no half-written files. Appending writes directly.

## Failures

"If it fails" decides whether the macro stops or continues. When it continues,
"Store error in" receives the message, or an empty text if the step worked. If a
server answers with an error status, the answer and status are stored as well.

Retries follow connection problems, time limits and the status codes 408, 429, 500,
502, 503 and 504, after 1, 2, 4… seconds or what the server asks for (at most a
minute). POST and PATCH are only repeated if the server did not process the request.

Stopping a macro interrupts all of these steps, removes incomplete files and closes
connections. If a drive does not respond, the macro still stops after three seconds.

## Dry runs

Dry runs check the permissions and read files, but write nothing and connect to
nothing. The variables for skipped results keep their values, so later steps may
behave differently from a real run.

## Limits

| | |
| --- | --- |
| Text from a file, answer or message | 4 MB |
| Entries of "List folder" | 10 000 |
| Waiting folder changes | 10 000 per watcher, 32 watchers |
| Waiting WebSocket messages | 1000 or 16 MB per connection, the oldest are dropped, 32 connections |

WebSocket connections are checked with a ping every 30 seconds and count as lost
after 90 seconds without an answer. Binary messages are ignored. They do not use
a proxy; HTTP steps use the one from the Windows settings.

The log shows addresses without user name, query and headers, and sizes instead of
contents. Headers are stored in the macro as they are, also in exported files.

## JSON

| Function | Result |
| --- | --- |
| `json(text, "items[0].name")` | The value at this place, empty if there is none or the text is empty. Objects and lists stay JSON |
| `json_count(text, "items")` | Number of entries |
| `is_json(text)` | true or false |
| `quote(text)` | The text as a JSON string, to build a body |
| `encode(text)` | The text for use in an address |

Names with special characters: `json(text, "[\"first.name\"]")`.
