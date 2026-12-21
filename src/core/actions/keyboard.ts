import { comboToSequence, normalizeCombo, parseCombo } from '../keys';
import type { ActionDefinition } from '../types';
import { clamp, truncate } from '../util';
import { num, str } from './helpers';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

function keySequenceError(key: string): string {
  return `Invalid key "${key || '—'}". Use a key name such as A, Space, F5, Enter or a combo like Ctrl+C.`;
}

const keyPress = defineAction({
  type: 'key.press',
  title: 'Press key',
  category: 'Keyboard',
  description: 'Press and release a key. Supports combos such as Ctrl+C. The key is held for the given hold time.',
  icon: 'key-press',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'key', label: 'Key / combo', type: 'key', placeholder: 'e.g. Space or Ctrl+Shift+E' },
    { key: 'holdMs', label: 'Hold time', type: 'number', integer: true, min: 0, max: 60_000, step: 10, unit: 'ms', help: 'Games often need 30–80 ms between key down and key up.' }
  ],
  defaults: () => ({ key: 'Space', holdMs: 40 }),
  summary: (p) => {
    const k = str(p, 'key', '');
    const canonical = normalizeCombo(k) ?? k ?? '—';
    const hold = Math.round(num(p, 'holdMs', 0));
    return `Press ${canonical}${hold > 0 ? ` · hold ${hold}ms` : ''}`;
  },
  validate: (p) => (parseCombo(str(p, 'key', '')) ? null : keySequenceError(str(p, 'key', ''))),
  estimateMs: (p) => Math.max(0, num(p, 'holdMs', 0)),
  async execute(ctx, p) {
    const combo = parseCombo(str(p, 'key', ''));
    if (!combo) throw new Error(keySequenceError(str(p, 'key', '')));
    const seq = comboToSequence(combo);
    const hold = clamp(Math.round(num(p, 'holdMs', 0)), 0, 60_000);
    for (const k of seq) await ctx.input.key(k.vk, true, !!k.extended);
    try {
      if (hold > 0) await ctx.sleep(hold);
    } finally {
      for (const k of [...seq].reverse()) await ctx.input.key(k.vk, false, !!k.extended);
    }
  }
});

function keyHoldAction(type: 'key.down' | 'key.up', title: string, icon: string, down: boolean): ActionDefinition {
  return defineAction({
    type,
    title,
    category: 'Keyboard',
    description: down
      ? 'Hold a key down (for walking, aiming, sprinting…) until a matching "Release key" step runs. Combos press the modifiers first.'
      : 'Release a key previously held with "Hold key". Combos release the main key and then the modifiers.',
    icon,
    role: 'action',
    inputs: [IN_PORT],
    outputs: [NEXT_PORT],
    params: [{ key: 'key', label: 'Key / combo', type: 'key', placeholder: 'e.g. W or Shift' }],
    defaults: () => ({ key: 'W' }),
    summary: (p) => {
      const canonical = normalizeCombo(str(p, 'key', '')) ?? str(p, 'key', '') ?? '—';
      return `${down ? 'Hold' : 'Release'} ${canonical}`;
    },
    validate: (p) => (parseCombo(str(p, 'key', '')) ? null : keySequenceError(str(p, 'key', ''))),
    estimateMs: () => 0,
    async execute(ctx, p) {
      const combo = parseCombo(str(p, 'key', ''));
      if (!combo) throw new Error(keySequenceError(str(p, 'key', '')));
      const seq = comboToSequence(combo);
      if (down) {
        for (const k of seq) await ctx.input.key(k.vk, true, !!k.extended);
      } else {
        for (const k of [...seq].reverse()) await ctx.input.key(k.vk, false, !!k.extended);
      }
    }
  });
}

const keyDown = keyHoldAction('key.down', 'Hold key', 'key-down', true);
const keyUp = keyHoldAction('key.up', 'Release key', 'key-up', false);

const keyType = defineAction({
  type: 'key.type',
  title: 'Type text',
  category: 'Keyboard',
  description: 'Type a string of text using Unicode key events. Works for chat boxes, launchers and text fields.',
  icon: 'type',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'text', label: 'Text', type: 'textarea', placeholder: 'Text to type…', rows: 3, maxLength: 2000 },
    { key: 'intervalMs', label: 'Delay per character', type: 'number', integer: true, min: 0, max: 2000, step: 5, unit: 'ms' }
  ],
  defaults: () => ({ text: '', intervalMs: 35 }),
  summary: (p) => {
    const text = str(p, 'text', '');
    const interval = Math.round(num(p, 'intervalMs', 0));
    return text.length === 0 ? 'Type text (empty)' : `Type "${truncate(text, 34)}"${interval > 0 ? ` · ${interval}ms/char` : ''}`;
  },
  validate: (p) => (str(p, 'text', '').length === 0 ? 'Enter the text to type.' : null),
  estimateMs: (p) => Array.from(str(p, 'text', '')).length * Math.max(0, num(p, 'intervalMs', 0)),
  async execute(ctx, p) {
    const text = str(p, 'text', '');
    if (!text) throw new Error('Enter the text to type.');
    await ctx.input.typeText(text, clamp(Math.round(num(p, 'intervalMs', 0)), 0, 10_000));
  }
});

export const keyboardActions: ActionDefinition[] = [keyPress, keyDown, keyUp, keyType];
