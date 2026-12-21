import { defaultCondition, describeCondition, readCondition } from '../conditions';
import type { ActionDefinition, LogLevel, PortDef } from '../types';
import { truncate } from '../util';
import { str } from './helpers';
import { IN_PORT, defineAction } from './registry';

/*
 * Control-flow actions. Their runtime behaviour (branching, looping, break,
 * continue, stop) is implemented by the execution engine; the definitions in
 * this file describe their ports, properties and summaries.
 */

const IF_NEXT: PortDef = { id: 'out', label: 'Next', primary: true, hint: 'Continues after either branch finishes.' };

const ifAction = defineAction({
  type: 'flow.if',
  title: 'If condition',
  category: 'Control Flow',
  description: 'Run the Then branch when the condition is true, otherwise run the Else branch. Execution continues at the Next port afterwards.',
  icon: 'if',
  role: 'if',
  inputs: [IN_PORT],
  outputs: [
    { id: 'true', label: 'Then', nested: true, hint: 'Runs when the condition is true.' },
    { id: 'false', label: 'Else', nested: true, hint: 'Runs when the condition is false.' },
    IF_NEXT
  ],
  params: [{ key: 'condition', label: 'Condition', type: 'condition', help: 'Pixel conditions read the real screen, also in dry runs.' }],
  defaults: () => ({ condition: defaultCondition() }),
  summary: (p) => `If ${describeCondition(readCondition(p))}`,
  estimateMs: () => 0
});

const LOOP_NEXT: PortDef = { id: 'done', label: 'After loop', primary: true, hint: 'Continues once the loop has finished.' };

const loopAction = defineAction({
  type: 'flow.loop',
  title: 'Loop',
  category: 'Control Flow',
  description: 'Repeat the actions in the Body branch. Use count mode for a fixed number of repetitions, while mode for a condition, or infinite until stopped with "Exit loop".',
  icon: 'loop',
  role: 'loop',
  inputs: [IN_PORT],
  outputs: [{ id: 'body', label: 'Body', nested: true, hint: 'Repeated on every iteration.' }, LOOP_NEXT],
  params: [
    {
      key: 'mode',
      label: 'Repeat mode',
      type: 'select',
      options: [
        { value: 'count', label: 'Fixed number of times' },
        { value: 'while', label: 'While condition is true' },
        { value: 'infinite', label: 'Forever (stop with Exit loop or hotkey)' }
      ]
    },
    { key: 'count', label: 'Iterations', type: 'number', integer: true, min: 0, max: 1_000_000, showIf: (p) => (p.mode ?? 'count') === 'count' },
    { key: 'condition', label: 'Condition', type: 'condition', showIf: (p) => p.mode === 'while', help: 'Checked before every iteration.' },
    {
      key: 'maxIterations',
      label: 'Safety limit',
      type: 'number',
      integer: true,
      min: 1,
      max: 10_000_000,
      showIf: (p) => p.mode === 'while',
      help: 'The loop fails with an error if it runs longer than this many iterations.'
    },
    { key: 'intervalMs', label: 'Delay between iterations', type: 'number', integer: true, min: 0, max: 600_000, step: 10, unit: 'ms' }
  ],
  defaults: () => ({ mode: 'count', count: 3, condition: defaultCondition(), maxIterations: 100_000, intervalMs: 0 }),
  summary: (p) => {
    const mode = str(p, 'mode', 'count');
    if (mode === 'while') return `While ${describeCondition(readCondition(p))}`;
    if (mode === 'infinite') return 'Loop forever';
    return `Repeat ${Math.max(0, Math.round(Number(p.count) || 0))}×`;
  },
  validate: (p) => {
    if (str(p, 'mode', 'count') === 'count' && !(typeof p.count === 'number' && p.count >= 1)) {
      return 'Loop iterations must be at least 1.';
    }
    return null;
  },
  estimateMs: () => 0
});

const breakAction = defineAction({
  type: 'flow.break',
  title: 'Exit loop',
  category: 'Control Flow',
  description: 'Immediately leave the innermost loop and continue with the steps after it.',
  icon: 'break',
  role: 'break',
  inputs: [IN_PORT],
  outputs: [],
  params: [],
  defaults: () => ({}),
  summary: () => 'Exit innermost loop',
  estimateMs: () => 0
});

const continueAction = defineAction({
  type: 'flow.continue',
  title: 'Next iteration',
  category: 'Control Flow',
  description: 'Skip the rest of the current loop iteration and start the next one.',
  icon: 'continue',
  role: 'continue',
  inputs: [IN_PORT],
  outputs: [],
  params: [],
  defaults: () => ({}),
  summary: () => 'Skip to next loop iteration',
  estimateMs: () => 0
});

const stopAction = defineAction({
  type: 'flow.stop',
  title: 'End macro',
  category: 'Control Flow',
  description: 'Stop the whole macro run successfully at this point, including any outer loops.',
  icon: 'stop',
  role: 'stop',
  inputs: [IN_PORT],
  outputs: [],
  params: [],
  defaults: () => ({}),
  summary: () => 'End macro run',
  estimateMs: () => 0
});

const commentAction = defineAction({
  type: 'flow.comment',
  title: 'Comment',
  category: 'Control Flow',
  description: 'A note that does nothing at runtime. Use comments to document sections of a macro. Execution continues with the next step.',
  icon: 'note',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [{ id: 'out', label: 'Next', primary: true }],
  params: [{ key: 'text', label: 'Comment', type: 'textarea', placeholder: 'Notes for yourself — comments do nothing at runtime', rows: 3, maxLength: 1000 }],
  defaults: () => ({ text: '' }),
  summary: (p) => {
    const text = str(p, 'text', '').trim();
    return text ? `Note: ${truncate(text, 48)}` : 'Comment (empty)';
  },
  estimateMs: () => 0,
  execute: () => undefined
});

const LOG_LEVELS = [
  { value: 'info', label: 'Info' },
  { value: 'success', label: 'Success' },
  { value: 'warn', label: 'Warning' }
];

const logAction = defineAction({
  type: 'flow.log',
  title: 'Log message',
  category: 'Control Flow',
  description: 'Write a message to the run log. Useful for debugging branches and loop progress.',
  icon: 'log',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [{ id: 'out', label: 'Next', primary: true }],
  params: [
    { key: 'message', label: 'Message', type: 'text', placeholder: 'e.g. Loot round finished', maxLength: 500 },
    { key: 'level', label: 'Level', type: 'select', options: LOG_LEVELS }
  ],
  defaults: () => ({ message: 'Checkpoint', level: 'info' }),
  summary: (p) => `Log "${truncate(str(p, 'message', ''), 40)}"`,
  validate: (p) => (str(p, 'message', '').trim().length === 0 ? 'Enter a message to log.' : null),
  estimateMs: () => 0,
  execute(ctx, p) {
    const level = str(p, 'level', 'info') as LogLevel;
    ctx.log(level === 'success' || level === 'warn' ? level : 'info', str(p, 'message', ''));
  }
});

export const flowActions: ActionDefinition[] = [ifAction, loopAction, breakAction, continueAction, stopAction, commentAction, logAction];
