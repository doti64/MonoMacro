import type { MouseButton, Params } from '../types';

export function num(params: Params, key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function str(params: Params, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' ? v : fallback;
}

export function bool(params: Params, key: string, fallback: boolean): boolean {
  const v = params[key];
  return typeof v === 'boolean' ? v : fallback;
}

export function buttonName(button: unknown): MouseButton {
  return button === 'right' || button === 'middle' ? button : 'left';
}

export function buttonLabel(button: unknown): string {
  const b = buttonName(button);
  return b === 'left' ? 'Left' : b === 'right' ? 'Right' : 'Middle';
}

export const BUTTON_OPTIONS = [
  { value: 'left', label: 'Left button' },
  { value: 'right', label: 'Right button' },
  { value: 'middle', label: 'Middle button' }
];

export const CURVE_OPTIONS = [
  { value: 'smooth', label: 'Smooth (ease in/out)' },
  { value: 'linear', label: 'Linear (constant speed)' }
];
