import type { ActionContext, ActionDefinition } from '../types';
import { clamp, formatMs, toNumber } from '../util';
import { BUTTON_OPTIONS, CURVE_OPTIONS, bool, buttonLabel, buttonName, num, str } from './helpers';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

/** Animates the cursor from its current position to (x, y) over `duration` ms. */
export async function moveCursorTo(
  ctx: Pick<ActionContext, 'input' | 'sleep'>,
  x: number,
  y: number,
  duration: number,
  curve: string
): Promise<void> {
  const targetX = Math.round(x);
  const targetY = Math.round(y);
  const dur = clamp(Math.round(duration), 0, 3_600_000);
  if (dur <= 0) {
    await ctx.input.mouseMove(targetX, targetY);
    return;
  }
  const start = await ctx.input.cursorPos();
  if (start.x === targetX && start.y === targetY) {
    await ctx.sleep(dur);
    return;
  }
  const frames = clamp(Math.round(dur / 15), 1, 4000);
  const frameMs = dur / frames;
  for (let i = 1; i <= frames; i++) {
    await ctx.sleep(frameMs);
    const t = i / frames;
    const e = curve === 'smooth' ? t * t * (3 - 2 * t) : t;
    await ctx.input.mouseMove(Math.round(start.x + (targetX - start.x) * e), Math.round(start.y + (targetY - start.y) * e));
  }
}

const mouseMove = defineAction({
  type: 'mouse.move',
  title: 'Move cursor',
  category: 'Mouse',
  description: 'Move the mouse cursor to a screen coordinate. Set duration to 0 for an instant jump.',
  icon: 'move',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'x', label: 'X position', type: 'number', integer: true, unit: 'px' },
    { key: 'y', label: 'Y position', type: 'number', integer: true, unit: 'px' },
    { key: 'duration', label: 'Duration', type: 'number', min: 0, max: 3_600_000, step: 25, unit: 'ms', help: 'Time spent travelling to the target. 0 moves instantly.' },
    { key: 'curve', label: 'Curve', type: 'select', options: CURVE_OPTIONS }
  ],
  defaults: () => ({ x: 0, y: 0, duration: 300, curve: 'smooth' }),
  summary: (p) => {
    const d = toNumber(p.duration, 0);
    return `Move to (${Math.round(toNumber(p.x, 0))}, ${Math.round(toNumber(p.y, 0))})${d > 0 ? ` · ${formatMs(d)}` : ' · instant'}`;
  },
  estimateMs: (p) => Math.max(0, toNumber(p.duration, 0)),
  async execute(ctx, p) {
    await moveCursorTo(ctx, num(p, 'x', 0), num(p, 'y', 0), num(p, 'duration', 0), str(p, 'curve', 'smooth'));
  }
});

const mouseMoveRelative = defineAction({
  type: 'mouse.move_relative',
  title: 'Move cursor relatively',
  category: 'Mouse',
  description: 'Move the cursor by a delta from its current position. Useful when the game position varies.',
  icon: 'move-rel',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'dx', label: 'Offset X', type: 'number', integer: true, unit: 'px' },
    { key: 'dy', label: 'Offset Y', type: 'number', integer: true, unit: 'px' },
    { key: 'duration', label: 'Duration', type: 'number', min: 0, max: 3_600_000, step: 25, unit: 'ms' },
    { key: 'curve', label: 'Curve', type: 'select', options: CURVE_OPTIONS }
  ],
  defaults: () => ({ dx: 0, dy: 0, duration: 200, curve: 'smooth' }),
  summary: (p) => {
    const dx = Math.round(toNumber(p.dx, 0));
    const dy = Math.round(toNumber(p.dy, 0));
    const d = toNumber(p.duration, 0);
    return `Move by (${dx >= 0 ? '+' : ''}${dx}, ${dy >= 0 ? '+' : ''}${dy})${d > 0 ? ` · ${formatMs(d)}` : ' · instant'}`;
  },
  estimateMs: (p) => Math.max(0, toNumber(p.duration, 0)),
  async execute(ctx, p) {
    const cur = await ctx.input.cursorPos();
    await moveCursorTo(ctx, cur.x + num(p, 'dx', 0), cur.y + num(p, 'dy', 0), num(p, 'duration', 0), str(p, 'curve', 'smooth'));
  }
});

const mouseClick = defineAction({
  type: 'mouse.click',
  title: 'Click',
  category: 'Mouse',
  description: 'Press and release a mouse button. Optionally moves the cursor to a position first and repeats the click.',
  icon: 'mouse-click',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'button', label: 'Button', type: 'select', options: BUTTON_OPTIONS },
    { key: 'count', label: 'Click count', type: 'number', integer: true, min: 1, max: 100 },
    { key: 'holdMs', label: 'Hold time', type: 'number', integer: true, min: 0, max: 60_000, step: 10, unit: 'ms', help: 'How long the button stays pressed. Many games need 40–80 ms to register a click.' },
    { key: 'intervalMs', label: 'Interval between clicks', type: 'number', integer: true, min: 0, max: 60_000, step: 10, unit: 'ms' },
    { key: 'moveFirst', label: 'Move cursor to position first', type: 'checkbox' },
    { key: 'x', label: 'X position', type: 'number', integer: true, unit: 'px', showIf: (p) => p.moveFirst === true },
    { key: 'y', label: 'Y position', type: 'number', integer: true, unit: 'px', showIf: (p) => p.moveFirst === true }
  ],
  defaults: () => ({ button: 'left', count: 1, holdMs: 50, intervalMs: 80, moveFirst: false, x: 0, y: 0 }),
  summary: (p) => {
    const count = Math.max(1, Math.round(toNumber(p.count, 1)));
    const hold = toNumber(p.holdMs, 0);
    const parts = [`${buttonLabel(p.button)} click${count > 1 ? ` ×${count}` : ''}`];
    if (bool(p, 'moveFirst', false)) parts.push(`at (${Math.round(toNumber(p.x, 0))}, ${Math.round(toNumber(p.y, 0))})`);
    if (hold > 0) parts.push(`hold ${hold}ms`);
    return parts.join(' · ');
  },
  estimateMs: (p) => {
    const count = Math.max(1, Math.round(toNumber(p.count, 1)));
    const hold = Math.max(0, toNumber(p.holdMs, 0));
    const interval = Math.max(0, toNumber(p.intervalMs, 0));
    return count * hold + (count - 1) * interval;
  },
  async execute(ctx, p) {
    const button = buttonName(p.button);
    const count = clamp(Math.round(num(p, 'count', 1)), 1, 100);
    const hold = clamp(Math.round(num(p, 'holdMs', 0)), 0, 60_000);
    const interval = clamp(Math.round(num(p, 'intervalMs', 0)), 0, 60_000);
    if (bool(p, 'moveFirst', false)) await ctx.input.mouseMove(Math.round(num(p, 'x', 0)), Math.round(num(p, 'y', 0)));
    for (let i = 0; i < count; i++) {
      await ctx.input.mouseButton(button, true);
      try {
        if (hold > 0) await ctx.sleep(hold);
      } finally {
        await ctx.input.mouseButton(button, false);
      }
      if (i < count - 1 && interval > 0) await ctx.sleep(interval);
    }
  }
});

function buttonHoldAction(type: 'mouse.down' | 'mouse.up', title: string, icon: string, down: boolean): ActionDefinition {
  return defineAction({
    type,
    title,
    category: 'Mouse',
    description: down
      ? 'Press and hold a mouse button until a matching "Release mouse button" step runs.'
      : 'Release a mouse button previously held with "Hold mouse button".',
    icon,
    role: 'action',
    inputs: [IN_PORT],
    outputs: [NEXT_PORT],
    params: [{ key: 'button', label: 'Button', type: 'select', options: BUTTON_OPTIONS }],
    defaults: () => ({ button: 'left' }),
    summary: (p) => `${down ? 'Hold' : 'Release'} ${buttonLabel(p.button).toLowerCase()} button`,
    estimateMs: () => 0,
    async execute(ctx, p) {
      await ctx.input.mouseButton(buttonName(p.button), down);
    }
  });
}

const mouseDown = buttonHoldAction('mouse.down', 'Hold mouse button', 'mouse-down', true);
const mouseUp = buttonHoldAction('mouse.up', 'Release mouse button', 'mouse-up', false);

const mouseScroll = defineAction({
  type: 'mouse.scroll',
  title: 'Scroll wheel',
  category: 'Mouse',
  description: 'Scroll the mouse wheel up or down at the current cursor position.',
  icon: 'scroll',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'direction', label: 'Direction', type: 'select', options: [{ value: 'up', label: 'Up (away from you)' }, { value: 'down', label: 'Down (towards you)' }] },
    { key: 'amount', label: 'Notches', type: 'number', integer: true, min: 1, max: 100 },
    { key: 'intervalMs', label: 'Delay between notches', type: 'number', integer: true, min: 0, max: 5000, step: 10, unit: 'ms' }
  ],
  defaults: () => ({ direction: 'down', amount: 3, intervalMs: 30 }),
  summary: (p) => `Scroll ${p.direction === 'up' ? 'up' : 'down'} ×${Math.max(1, Math.round(toNumber(p.amount, 1)))}`,
  estimateMs: (p) => Math.max(0, Math.round(toNumber(p.amount, 1)) - 1) * Math.max(0, toNumber(p.intervalMs, 0)),
  async execute(ctx, p) {
    const dir = p.direction === 'up' ? 1 : -1;
    const amount = clamp(Math.round(num(p, 'amount', 1)), 1, 100);
    const interval = clamp(Math.round(num(p, 'intervalMs', 0)), 0, 5000);
    for (let i = 0; i < amount; i++) {
      await ctx.input.wheel(dir * 120);
      if (i < amount - 1 && interval > 0) await ctx.sleep(interval);
    }
  }
});

const mouseDrag = defineAction({
  type: 'mouse.drag',
  title: 'Drag',
  category: 'Mouse',
  description: 'Move to a start position, press a mouse button, drag to an end position and release.',
  icon: 'drag',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'x1', label: 'Start X', type: 'number', integer: true, unit: 'px' },
    { key: 'y1', label: 'Start Y', type: 'number', integer: true, unit: 'px' },
    { key: 'x2', label: 'End X', type: 'number', integer: true, unit: 'px' },
    { key: 'y2', label: 'End Y', type: 'number', integer: true, unit: 'px' },
    { key: 'button', label: 'Button', type: 'select', options: BUTTON_OPTIONS },
    { key: 'duration', label: 'Drag duration', type: 'number', integer: true, min: 0, max: 600_000, step: 50, unit: 'ms' }
  ],
  defaults: () => ({ x1: 0, y1: 0, x2: 0, y2: 0, button: 'left', duration: 500 }),
  summary: (p) => {
    const q = (k: string) => Math.round(toNumber(p[k], 0));
    return `Drag ${buttonLabel(p.button).toLowerCase()} (${q('x1')}, ${q('y1')}) → (${q('x2')}, ${q('y2')}) · ${formatMs(toNumber(p.duration, 0))}`;
  },
  estimateMs: (p) => Math.max(0, toNumber(p.duration, 0)),
  async execute(ctx, p) {
    const button = buttonName(p.button);
    await ctx.input.mouseMove(Math.round(num(p, 'x1', 0)), Math.round(num(p, 'y1', 0)));
    await ctx.input.mouseButton(button, true);
    try {
      await moveCursorTo(ctx, num(p, 'x2', 0), num(p, 'y2', 0), num(p, 'duration', 0), 'smooth');
    } finally {
      await ctx.input.mouseButton(button, false);
    }
  }
});

export const mouseActions: ActionDefinition[] = [mouseMove, mouseMoveRelative, mouseClick, mouseDown, mouseUp, mouseScroll, mouseDrag];
