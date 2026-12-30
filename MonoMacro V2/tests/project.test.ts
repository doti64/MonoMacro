/** Editing whole projects. Running and storing them is tested in crates/core/tests. */
import { describe, expect, it } from 'vitest';
import { createEmptyMacro } from '@core/factory';
import { createAction } from '@core/ops';
import {
  addAsset,
  addScript,
  addVariable,
  callsOf,
  commitScript,
  deleteScript,
  duplicateScript,
  focusScript,
  getScript,
  listScripts,
  moveItem,
  moveOperation,
  operationsOf,
  renameVariable,
  setEntryScript,
  stepDef,
  updateScriptInfo,
  updateVariable
} from '@core/project';
import type { ActionInstance, Connection, Macro, Params, Value, ValueType } from '@core/types';
import { validateMacro } from '@core/validate';

/** A step: type, parameters, computed parameters and nested steps. */
interface Step {
  type: string;
  params?: Params;
  bindings?: Record<string, string>;
  body?: Step[];
}

let counter = 0;

function build(steps: Step[]): { actions: ActionInstance[]; connections: Connection[] } {
  const actions: ActionInstance[] = [];
  const connections: Connection[] = [];
  const chain = (list: Step[], from: { id: string; port: string } | null): void => {
    let prev = from;
    for (const step of list) {
      const id = `t${++counter}`;
      const base = createAction(step.type);
      actions.push({
        ...base,
        id,
        params: { ...base.params, ...step.params },
        order: actions.length,
        ...(step.bindings ? { bindings: step.bindings } : {})
      });
      if (prev) connections.push({ id: `${prev.id}:${prev.port}`, from: prev.id, fromPort: prev.port, to: id });
      if (step.body) chain(step.body, { id, port: step.type === 'flow.loop' ? 'body' : 'true' });
      prev = { id, port: step.type === 'flow.loop' ? 'done' : 'out' };
    }
  };
  chain(steps, null);
  return { actions, connections };
}

function withSteps(macro: Macro, id: string, steps: Step[]): Macro {
  return commitScript(macro, id, { ...focusScript(macro, id), ...build(steps) });
}

type Vars = Record<string, [ValueType, Value]>;
interface ScriptSpec {
  kind?: 'script' | 'operation';
  inputs?: Vars;
  outputs?: Vars;
  variables?: Vars;
}

/** Adds a script; variable ids are looked up by name with `idOf`. */
function script(macro: Macro, name: string, spec: ScriptSpec = {}): { macro: Macro; id: string } {
  const res = addScript(macro, spec.kind ?? 'script', name);
  let next = res.macro;
  for (const list of ['inputs', 'outputs', 'variables'] as const) {
    for (const [n, [type, value]] of Object.entries(spec[list] ?? {})) next = addVariable(next, res.id, list, { name: n, type, value }).macro;
  }
  return { macro: next, id: res.id };
}

function idOf(macro: Macro, scriptId: string, name: string): string {
  const { inputs, outputs, variables } = getScript(macro, scriptId)!.info;
  return [...inputs, ...outputs, ...variables].find((v) => v.name === name)!.id;
}

function call(macro: Macro, target: string, args: Record<string, string> = {}, results: Record<string, string> = {}): Step {
  const byId = (map: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(map).map(([k, v]) => [idOf(macro, target, k), v]));
  return { type: getScript(macro, target)!.kind === 'operation' ? 'custom.run' : 'script.call', params: { target, args: byId(args), results: byId(results) } };
}

const type = (expression: string): Step => ({ type: 'key.type', bindings: { text: expression } });
const set = (variable: string, value: string): Step => ({ type: 'var.set', params: { name: variable, value } });

const errorsOf = (macro: Macro): string[] => validateMacro(macro).filter((i) => i.level === 'error').map((i) => i.message);
const empty = (): Macro => createEmptyMacro({ name: 'Test' });

/** Doubling operation used by a main script. */
function doubler(): { macro: Macro; op: string } {
  const { macro, id: op } = script(empty(), 'Double', { kind: 'operation', inputs: { n: ['number', 1] }, outputs: { twice: ['number', 0] } });
  let m = withSteps(macro, op, [set('twice', 'n * 2')]);
  m = addVariable(m, m.entry.id, 'variables', { name: 'x' }).macro;
  m = withSteps(m, m.entry.id, [call(m, op, { n: '4' }, { twice: 'x' }), type('x')]);
  return { macro: m, op };
}

describe('entry point', () => {
  it('can be moved to another script without losing steps', () => {
    const { macro, id } = script(empty(), 'Other');
    let m = withSteps(macro, id, [type('"other"')]);
    m = withSteps(m, m.entry.id, [type('"main"')]);
    const oldEntry = m.entry.id;
    const steps = m.actions;
    m = setEntryScript(m, id);
    expect(m.entry.name).toBe('Other');
    expect(m.scripts.map((s) => s.id)).toEqual([oldEntry]);
    expect(getScript(m, oldEntry)!.body.actions).toEqual(steps);
    expect(m.actions[0].bindings).toEqual({ text: '"other"' });
  });
});

describe('calls', () => {
  it('reports the path of a recursion', () => {
    const a = script(empty(), 'A');
    const b = script(a.macro, 'B');
    let m = withSteps(b.macro, a.id, [call(b.macro, b.id)]);
    m = withSteps(m, b.id, [call(m, a.id)]);
    m = withSteps(m, m.entry.id, [call(m, a.id)]);
    expect(errorsOf(m).join()).toContain('A → B → A');
  });

  it('allows calling the same script twice in a row', () => {
    const { macro, id } = script(empty(), 'Twice');
    let m = withSteps(macro, id, [type('"t"')]);
    m = withSteps(m, m.entry.id, [call(m, id), call(m, id)]);
    expect(errorsOf(m)).toEqual([]);
  });

  it('shows renames of an operation at every use', () => {
    const { macro, op } = doubler();
    const other = script(macro, 'Other', { variables: { y: ['number', 0] } });
    let m = withSteps(other.macro, other.id, [call(other.macro, op, { n: '10' }, { twice: 'y' }), type('y')]);
    m = updateScriptInfo(m, op, { name: 'Triple' });
    expect(errorsOf(m)).toEqual([]);
    expect(callsOf(m, op).map((u) => stepDef(m, u.action).title)).toEqual(['Triple', 'Triple']);
    expect(m.operations).toHaveLength(1);
  });

  it('reports calls to a deleted operation', () => {
    const { macro, op } = doubler();
    expect(errorsOf(deleteScript(macro, op))).toHaveLength(1);
  });

  it('duplicates get their own step ids', () => {
    const { macro, op } = doubler();
    const { macro: m } = duplicateScript(macro, op);
    const ids = listScripts(m).flatMap((s) => s.body.actions.map((a) => a.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(m.operations.map((o) => o.name)).toEqual(['Double', 'Double copy']);
  });
});

describe('renaming variables', () => {
  it('updates every use, but not hidden or quoted names', () => {
    const { macro, id } = script(empty(), 'Shadow', { variables: { v: ['number', 5] } });
    const shared = addVariable(macro, null, 'variables', { name: 'v', value: 1 });
    let m = withSteps(shared.macro, id, [type('v')]);
    m = withSteps(m, 'main', [set('v', 'v + 1'), type('"v" + v'), call(m, id)]);
    m = renameVariable(m, null, 'variables', shared.def.id, 'w');
    expect(errorsOf(m)).toEqual([]);
    expect(getScript(m, id)!.body.actions[0].bindings).toEqual({ text: 'v' });
    expect(m.actions[0].params).toMatchObject({ name: 'w', value: 'w + 1' });
    expect(m.actions[1].bindings).toEqual({ text: '"v" + w' });
  });

  it('refuses invalid names', () => {
    const { macro, def } = addVariable(empty(), null, 'variables', { name: 'a' });
    expect(renameVariable(macro, null, 'variables', def.id, 'not valid')).toBe(macro);
    expect(updateVariable(macro, null, 'variables', def.id, { value: 4 }).variables[0].value).toBe(4);
  });
});

describe('custom operations of a script', () => {
  /** Main holds `Shared`; Farm holds `Dig`, `Sell` and `Rest`. Farm calls Dig, Dig calls Sell. */
  function farm() {
    const shared = script(empty(), 'Shared', { kind: 'operation' });
    const { macro, id } = script(shared.macro, 'Farm');
    const ids: Record<string, string> = { Shared: shared.id, Farm: id };
    let m = macro;
    for (const name of ['Dig', 'Sell', 'Rest']) {
      const res = addScript(m, 'operation', name, id);
      m = withSteps(res.macro, res.id, [type('"x"')]);
      ids[name] = res.id;
    }
    m = withSteps(m, id, [call(m, ids.Dig), call(m, ids.Shared)]);
    m = withSteps(m, ids.Dig, [call(m, ids.Sell)]);
    m = withSteps(m, ids.Shared, [type('"s"')]);
    m = withSteps(m, m.entry.id, [call(m, id)]);
    return { m, ids };
  }
  const names = (m: Macro, id: string): string[] => operationsOf(m, id).map((o) => o.name);

  it('are listed after their script', () => {
    const { m, ids } = farm();
    expect(errorsOf(m)).toEqual([]);
    expect(listScripts(m).map((s) => s.info.name)).toEqual(['Main', 'Shared', 'Farm', 'Dig', 'Sell', 'Rest']);
    // Macros from before have no owners.
    const old = { ...m, operations: m.operations.map(({ owner: _, ...o }) => o) };
    expect(names(old, 'main')).toEqual(['Shared', 'Dig', 'Sell', 'Rest']);
    expect(names(setEntryScript(m, ids.Farm), ids.Farm)).toEqual(['Dig', 'Sell', 'Rest']);
  });

  it('move within and between scripts', () => {
    const { m, ids } = farm();
    let next = moveItem(m, ids.Rest, -1);
    expect(names(next, ids.Farm)).toEqual(['Dig', 'Rest', 'Sell']);
    next = moveOperation(next, ids.Dig, 'main');
    expect([names(next, 'main'), names(next, ids.Farm)]).toEqual([['Shared', 'Dig'], ['Rest', 'Sell']]);
    expect(errorsOf(next)).toEqual([]);
    // Skips the operations of other scripts in between
    next = moveItem(next, ids.Dig, -1);
    expect([names(next, 'main'), names(next, ids.Farm)]).toEqual([['Dig', 'Shared'], ['Rest', 'Sell']]);
    expect(moveItem(next, ids.Dig, -1).operations).toEqual(next.operations);
  });

  it('are copied and removed with their script', () => {
    const { m, ids } = farm();
    const { macro: copied, id } = duplicateScript(m, ids.Farm);
    expect(names(copied, id)).toEqual(['Dig copy', 'Sell copy', 'Rest copy']);
    expect(errorsOf(copied)).toEqual([]);
    const targets = (scriptId: string): string[] => getScript(copied, scriptId)!.body.actions.map((a) => getScript(copied, String(a.params.target))!.info.name);
    expect(targets(id)).toEqual(['Dig copy', 'Shared']);
    expect(targets(operationsOf(copied, id)[0].id)).toEqual(['Sell copy']);
    expect(targets(ids.Farm)).toEqual(['Dig', 'Shared']);

    const removed = deleteScript(copied, id);
    expect(removed.operations.map((o) => o.name)).toEqual(['Shared', 'Dig', 'Sell', 'Rest']);
    expect(errorsOf(removed)).toEqual([]);
    // A copy of a single operation stays in its script.
    expect(names(duplicateScript(m, ids.Dig).macro, ids.Farm)).toEqual(['Dig', 'Sell', 'Rest', 'Dig copy']);
  });
});
