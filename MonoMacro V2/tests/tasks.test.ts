/** Editing macros with tasks. Running them is tested in crates/core/tests/tasks.rs. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createEmptyMacro } from '@core/factory';
import { createAction } from '@core/ops';
import { addScript, addVariable, commitScript, createStep, duplicateScript, focusScript, getScript, setEntryScript, setKeepInput, setTaskName, stepDef, taskNames, updateScriptInfo } from '@core/project';
import { formatRunLog } from '@core/runLog';
import type { ActionInstance, Macro, Params } from '@core/types';
import { estimateDurationMs, validateMacro } from '@core/validate';

const step = (id: string, type: string, params: Params, bindings?: Record<string, string>): ActionInstance => {
  const base = type.includes(':') ? createStep(type) : createAction(type);
  return { ...base, id, params: { ...base.params, ...params }, ...(bindings ? { bindings } : {}) };
};

/** Main starts the operation "Op" as a task; the given steps follow. */
function withSteps(steps: ActionInstance[], start: Params = {}): { macro: Macro; op: string } {
  const { macro: empty, id: op } = addScript(createEmptyMacro({ name: 'Test' }), 'operation', 'Op');
  const macro = commitScript(empty, op, { ...focusScript(empty, op), actions: [step('w', 'flow.wait', { ms: 1000 })] });
  const actions = [step('start', `custom.run:${op}`, { task: true, ...start }), ...steps];
  const connections = actions.slice(1).map((a, i) => ({ id: `${actions[i].id}:out`, from: actions[i].id, fromPort: 'out', to: a.id }));
  return { macro: { ...macro, actions, connections }, op };
}

const errors = (m: Macro): string[] => validateMacro(m).filter((i) => i.level === 'error').map((i) => i.message);
const param = (m: Macro, id: string, key: string): unknown => m.actions.find((a) => a.id === id)?.params[key];

it('knows the names of tasks', () => {
  const { macro, op } = withSteps([step('stop', 'task.stop', { task: 'op ' })]);
  expect(taskNames(macro)).toEqual(['Op']);
  expect(errors(macro)).toEqual([]);
  expect(stepDef(macro, macro.actions[0]).summary({})).toBe('Separate task');
  // It does not hold up the main script.
  expect(estimateDurationMs(macro)).toBe(0);
  const plain = { ...macro, actions: [step('start', `custom.run:${op}`, {}), macro.actions[1]] };
  expect(errors(plain)).toEqual(['Stop task: No step starts a task named "op".']);
});

it('renames tasks together with the steps that use them', () => {
  const uses = (): ActionInstance[] => [
    step('wait', 'task.wait', { task: 'Op' }),
    step('if', 'flow.if', { condition: { type: 'expr', expression: 'not task_running("op") and x == "Op"' } }),
    step('log', 'flow.log', { message: '${task_running(\'Op\')} Op' }),
    step('bound', 'flow.wait', {}, { ms: 'if(task_running( "Op" ), 1, 2)' })
  ];
  const { macro, op } = withSteps(uses());
  const renamed = updateScriptInfo(macro, op, { name: 'Watch' });
  expect(param(renamed, 'wait', 'task')).toBe('Watch');
  expect(param(renamed, 'if', 'condition')).toMatchObject({ expression: 'not task_running("Watch") and x == "Op"' });
  expect(param(renamed, 'log', 'message')).toBe('${task_running("Watch")} Op');
  expect(renamed.actions.find((a) => a.id === 'bound')?.bindings).toEqual({ ms: 'if(task_running( "Watch" ), 1, 2)' });

  const named = setTaskName(macro, 'start', ' Mine ');
  expect([param(named, 'start', 'taskName'), param(named, 'wait', 'task'), ...taskNames(named)]).toEqual(['Mine', 'Mine', 'Mine']);
  // The operation can now be renamed without any effect on the task.
  expect(param(updateScriptInfo(named, op, { name: 'Other' }), 'wait', 'task')).toBe('Mine');
  expect(param(setTaskName(named, 'start', ''), 'wait', 'task')).toBe('Op');

  // Another step still starts a task with the old name.
  const two = withSteps([step('second', `custom.run:${op}`, { task: true, taskName: 'Op' }), ...uses()]).macro;
  expect(param(setTaskName(two, 'second', 'New'), 'wait', 'task')).toBe('Op');
});

it('explains what is not possible', () => {
  const { macro, op } = withSteps([]);
  const inner = commitScript(macro, op, { ...focusScript(macro, op), actions: [step('again', `custom.run:${op}`, { task: true, taskAgain: 'restart' })] });
  expect(errors(inner)).toEqual([]);
  const recursive = commitScript(macro, op, { ...focusScript(macro, op), actions: [step('again', `custom.run:${op}`, {})] });
  expect(errors(recursive)[0]).toContain('Recursive call');

  const { macro: out, def } = addVariable(macro, op, 'outputs', { name: 'result' });
  const store = (m: Macro): Macro => ({ ...m, actions: [step('start', `custom.run:${op}`, { task: true, results: { [def.id]: 'v' } })] });
  expect(errors(store(addVariable(out, null, 'variables', { name: 'v' }).macro))).toEqual([]);
  expect(errors(store(addVariable(out, out.entry.id, 'variables', { name: 'v' }).macro))[0]).toContain('only store its results in shared variables');
});

it('keeps mouse and keyboard', () => {
  const { macro, op } = withSteps([]);
  const kept = setKeepInput(macro, op, true);
  expect(kept.operations[0].keepInput).toBe(true);
  const copy = duplicateScript(kept, op);
  expect(copy.macro.operations.map((o) => o.keepInput)).toEqual([true, true]);
  expect('keepInput' in setKeepInput(kept, op, false).operations[0]).toBe(false);
  // The main script cannot keep them.
  const { macro: two, id } = addScript(macro, 'script', 'Second');
  const entry = setEntryScript(setKeepInput(two, id, true), id);
  expect('keepInput' in entry.entry).toBe(false);
  expect(getScript(entry, id)?.kind).toBe('entry');
});

it('writes the task into saved logs', () => {
  const text = formatRunLog([{ kind: 'info', message: 'hi', time: 0, task: 'Watch', step: 'Log' }, { kind: 'info', message: 'main', time: 0 }], { macroName: 'M' });
  expect(text).toContain('INFO     (Watch) hi [Log]');
  expect(text).toContain('INFO     main');
});

it('has a working example', () => {
  const { macro } = JSON.parse(readFileSync('examples/farm-and-watch.mmacro', 'utf8')) as { macro: Macro };
  expect(validateMacro(macro)).toEqual([]);
  expect(taskNames(macro)).toEqual(['Watch health']);
});
