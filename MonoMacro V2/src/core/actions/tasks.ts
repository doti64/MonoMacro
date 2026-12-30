/** Steps that control running tasks. A task is a call with "Run as separate task", see script.ts. */
import type { ActionDefinition, ParamField, Params } from '../types';
import { formatMs, truncate } from '../util';
import { num, str } from './helpers';
import { ON_ERROR, moduleAction } from './modules';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

const CATEGORY = 'Tasks';

const task = (help: string): ParamField => ({ key: 'task', label: 'Task', type: 'task', help });

function what(p: Params): string {
  const name = str(p, 'task', '').trim();
  return name ? `"${truncate(name, 40)}"` : 'all tasks';
}

function control(type: string, title: string, icon: string, description: string, help: string): ActionDefinition {
  const verb = title.split(' ')[0];
  return defineAction({
    type,
    title,
    category: CATEGORY,
    description,
    icon,
    role: 'action',
    inputs: [IN_PORT],
    outputs: [NEXT_PORT],
    params: [task(help)],
    defaults: () => ({ task: '' }),
    summary: (p) => `${verb} ${what(p)}`,
    estimateMs: () => 0
  });
}

export const taskActions: ActionDefinition[] = [
  moduleAction(CATEGORY, {
    type: 'task.wait',
    title: 'Wait for task',
    description: 'Wait until a task is done. To start one, turn on "Run as separate task" in a step that runs a script or custom operation.',
    icon: 'task-wait',
    params: [
      task('Continues at once if it is not running.'),
      { key: 'timeoutMs', label: 'Wait at most', type: 'number', min: 0, max: 86_400_000, step: 1000, unit: 'ms', integer: true, help: '0 = no limit. Taking longer counts as a failure.' }
    ],
    defaults: { task: '', timeoutMs: 0 },
    summary: (p) => {
      const limit = Math.round(num(p, 'timeoutMs', 0));
      return `Wait for ${what(p)}${limit > 0 ? ` · at most ${formatMs(limit)}` : ''}`;
    }
  }),
  control('task.stop', 'Stop task', 'task-stop', 'End a task before it is done. Keys and buttons it holds are released.', 'Stops every task with this name and waits until it let go of its keys.'),
  control('task.pause', 'Pause task', 'task-pause', 'Hold a task before its next step until it is resumed.', 'A step that is being carried out is finished first.'),
  control('task.resume', 'Resume task', 'task-resume', 'Let a paused task go on.', 'Has no effect on tasks that are not paused.')
];
