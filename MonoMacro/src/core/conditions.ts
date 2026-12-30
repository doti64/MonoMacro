import type { Condition, Params } from './types';
export type { Condition } from './types';

/** Condition helpers shared by action definitions, the engine and the UI. */

export function defaultCondition(): Condition {
  return { type: 'pixel', x: 0, y: 0, color: '#ffffff', tolerance: 10, chance: 50 };
}

export function normalizeHexColor(input: unknown, fallback = '#ffffff'): string {
  if (typeof input === 'string') {
    const m = input.trim().match(/^#?([0-9a-fA-F]{6})$/);
    if (m) return `#${m[1].toLowerCase()}`;
    const short = input.trim().match(/^#?([0-9a-fA-F]{3})$/);
    if (short) {
      const [r, g, b] = short[1].toLowerCase();
      return `#${r}${r}${g}${g}${b}${b}`;
    }
  }
  return fallback;
}

export function parseHexColor(hex: string): { r: number; g: number; b: number } | null {
  const m = normalizeHexColor(hex, '').match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/);
  if (!m) return null;
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) };
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function normalizeCondition(input: unknown): Condition {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<Condition>;
  if (raw.type === 'expr') return { type: 'expr', expression: typeof raw.expression === 'string' ? raw.expression : '' };
  const type = raw.type === 'chance' ? 'chance' : 'pixel';
  if (type === 'chance') {
    return { type: 'chance', chance: Math.min(100, Math.max(0, Math.round(num(raw.chance, 50)))) };
  }
  return {
    type: 'pixel',
    x: Math.round(num(raw.x, 0)),
    y: Math.round(num(raw.y, 0)),
    color: normalizeHexColor(raw.color, '#ffffff'),
    tolerance: Math.min(100, Math.max(0, Math.round(num(raw.tolerance, 10))))
  };
}

export function readCondition(params: Params, key = 'condition'): Condition {
  return normalizeCondition(params[key]);
}

export function describeCondition(cond: Condition): string {
  const c = normalizeCondition(cond);
  if (c.type === 'expr') return c.expression?.trim() || '(empty expression)';
  if (c.type === 'chance') return `random chance ${c.chance}%`;
  return `pixel (${c.x}, ${c.y}) = ${(c.color ?? '#ffffff').toUpperCase()} ±${c.tolerance}%`;
}
