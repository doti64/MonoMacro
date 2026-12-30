import { parseExpression } from '../expressions';
import type { ActionDefinition } from '../types';
import { truncate } from '../util';
import { str } from './helpers';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

/*
 * Variables and calls. Calls are carried out by the execution engine. Their
 * parameters are `target` (script id), `args` (input id → expression) and
 * `results` (output id → variable name). The editors show them with the name
 * of the called script, see `stepDef` in project.ts.
 */

export const CALL_SCRIPT = 'script.call';
export const CALL_OPERATION = 'custom.run';

function callAction(type: string, title: string, category: string, icon: string): ActionDefinition {
  return defineAction({
    type,
    title,
    category,
    description: 'Runs its steps with the given inputs, then continues with the next step.',
    icon,
    role: 'call',
    hidden: true,
    inputs: [IN_PORT],
    outputs: [NEXT_PORT],
    params: [],
    defaults: () => ({ target: '', args: {}, results: {} }),
    summary: () => title,
    estimateMs: () => 0
  });
}

const returnAction = defineAction({
  type: 'script.return',
  title: 'Return',
  category: 'Scripts',
  description: 'Leave the current script or custom operation early. Its outputs keep the values they have at this point.',
  icon: 'return',
  role: 'return',
  inputs: [IN_PORT],
  outputs: [],
  params: [],
  defaults: () => ({}),
  summary: () => 'Return to the caller',
  estimateMs: () => 0
});

const setVariable = defineAction({
  type: 'var.set',
  title: 'Set variable',
  category: 'Variables',
  description: 'Calculate a value and store it in a variable or output, e.g. count + 1.',
  icon: 'variable',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'name', label: 'Variable', type: 'variable' },
    { key: 'value', label: 'Value', type: 'expression', placeholder: 'e.g. count + 1' }
  ],
  defaults: () => ({ name: '', value: '0' }),
  summary: (p) => `${str(p, 'name', '') || '(no variable)'} = ${truncate(str(p, 'value', ''), 44)}`,
  validate: (p) => {
    if (!str(p, 'name', '')) return 'Choose a variable to set.';
    try {
      parseExpression(str(p, 'value', ''));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  },
  estimateMs: () => 0,
  execute(ctx, p) {
    const name = str(p, 'name', '');
    const value = ctx.setVariable(name, ctx.evaluate(str(p, 'value', '')));
    ctx.log('info', `${name} is now ${JSON.stringify(value)}`);
  }
});

export const scriptActions: ActionDefinition[] = [
  setVariable,
  callAction(CALL_SCRIPT, 'Run script', 'Scripts', 'script'),
  returnAction,
  callAction(CALL_OPERATION, 'Custom operation', 'Custom', 'custom')
];
