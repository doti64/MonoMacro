# Tasks

A task is a script or custom operation that runs at the same time as the rest of the
macro. To start one, add a step that runs it and turn on **Run as separate task** in the
inspector. The next step begins right away.

| Setting | Meaning |
| --- | --- |
| Task name | Used in the run log and by the steps below. Normally the name of the operation |
| If it is already running | Leave it running, stop it and start again, or start another one |
| If it fails | Stop the macro, or stop only this task |
| When the main script ends | Let it finish, or stop it. Choose "Stop it" for tasks that repeat forever |

## Control

| Step | What it does |
| --- | --- |
| Wait for task | Waits for one task or all others, if you want with a time limit. Goes on at once if the task is not running |
| Stop task | Ends it, releases its keys and waits until that is done |
| Pause task, Resume task | Holds it before its next step |

"All tasks" never includes the task that contains the step. If several tasks have the same
name, the steps apply to all of them. In conditions, `task_running("Watch health")` is true
while such a task exists, and `tasks_running()` is the number of tasks.

**End macro**, **Stop** and F8 end the main script and all tasks.

## Mouse and keyboard

There is only one mouse and one keyboard, so tasks take turns, in the order they asked. A
click, a drag, a key press or a typed text is never interrupted. Copying to the clipboard
takes a turn too.

Between two steps another task may get its turn. If steps belong together, such as "hold
Shift, click, release Shift", put them in a custom operation and turn on **Keep mouse and
keyboard** in its settings. The others then wait until it is done, so keep it short. While
it waits for a task or is paused, others can use mouse and keyboard.

## Variables

- Shared variables are the same for all tasks. A step that calculates and stores a value
  does both at once, so `count = count + 1` counts correctly.
- Every task has its own local variables.
- Outputs of a task are stored when it is done, and only in shared variables. Use "Wait for
  task" before you read them.
- WebSocket connections, recognition models and the limits of Discord also belong to the
  whole macro.

## Debugging

A breakpoint in any task pauses all of them. Step and Step over follow the task that was
paused. A step that takes long, such as Wait, is finished in the other tasks before they
hold.

## Limits

- 32 tasks at the same time. A macro can start any number over time.
- If everything that still runs waits for each other or is paused, the waiting step fails
  with a message instead of hanging forever.

## How it works

Each task has a thread with its own engine and stop signal (`crates/core/src/engine.rs`).
`crates/core/src/tasks.rs` knows the running tasks and whose turn it is. Tasks that have
ended leave nothing behind, so they are fine for macros that run for weeks.
