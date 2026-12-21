import type { ActionDefinition } from '../types';
import { formatMs } from '../util';
import { num } from './helpers';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

const wait = defineAction({
  type: 'flow.wait',
  title: 'Wait',
  category: 'Timing',
  description: 'Pause the macro for a fixed time. Add jitter to vary the delay by a random amount on each run.',
  icon: 'timer',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'ms', label: 'Duration', type: 'number', integer: true, min: 0, max: 3_600_000, step: 50, unit: 'ms', help: 'Delay in milliseconds. 1000 ms = 1 second.' },
    { key: 'jitterMs', label: 'Random jitter (±)', type: 'number', integer: true, min: 0, max: 600_000, step: 10, unit: 'ms', help: 'Each run waits Duration ± a random value up to this amount.' }
  ],
  defaults: () => ({ ms: 500, jitterMs: 0 }),
  summary: (p) => {
    const ms = Math.max(0, num(p, 'ms', 0));
    const jitter = Math.max(0, num(p, 'jitterMs', 0));
    return `Wait ${formatMs(ms)}${jitter > 0 ? ` ±${jitter}ms` : ''}`;
  },
  estimateMs: (p) => Math.max(0, num(p, 'ms', 0)),
  async execute(ctx, p) {
    const ms = Math.max(0, num(p, 'ms', 0));
    const jitter = Math.max(0, num(p, 'jitterMs', 0));
    const delay = Math.max(0, Math.round(ms + (jitter > 0 ? (ctx.rng() * 2 - 1) * jitter : 0)));
    await ctx.sleep(delay);
  }
});

export const timingActions: ActionDefinition[] = [wait];
