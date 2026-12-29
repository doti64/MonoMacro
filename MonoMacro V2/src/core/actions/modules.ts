/** Parameters that the steps of the built-in modules share. Rust counterpart: crates/core/src/modules.rs. */
import type { ActionDefinition, ParamField, Params, ValueType } from '../types';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';
import { str } from './helpers';

export const output = (key: string, label: string, valueType: ValueType, help?: string): ParamField => ({ key, label, type: 'output', valueType, help });

export const ON_ERROR: ParamField[] = [
  {
    key: 'onError',
    label: 'If it fails',
    type: 'select',
    options: [
      { value: 'stop', label: 'Stop the macro' },
      { value: 'continue', label: 'Continue with the next step' }
    ]
  },
  {
    ...output('errorTo', 'Store error in', 'text', 'Text that says what went wrong. Empty if the step worked, so an If step can check it.'),
    showIf: (p) => p.onError === 'continue'
  }
];

/** Why a step cannot run, for texts that must not be empty. */
export function required(p: Params, texts: Record<string, string>): string | null {
  return Object.entries(texts).find(([key]) => !str(p, key, '').trim())?.[1] ?? null;
}

type Step = Pick<ActionDefinition, 'type' | 'title' | 'description' | 'icon' | 'params' | 'summary' | 'validate'> & { defaults: Params };

export function moduleAction(category: string, { params, defaults, ...step }: Step): ActionDefinition {
  return defineAction({
    ...step,
    category,
    role: 'action',
    inputs: [IN_PORT],
    outputs: [NEXT_PORT],
    params: [...params, ...ON_ERROR],
    defaults: () => ({ ...defaults, onError: 'stop', errorTo: '' }),
    estimateMs: () => 0
  });
}
