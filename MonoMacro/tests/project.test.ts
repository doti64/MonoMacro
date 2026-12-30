import { describe, expect, it } from 'vitest';
import { MacroDebugger, type PauseInfo } from '@core/engine/debugger';
import { runMacro, type RunResult } from '@core/engine/engine';
import { createEmptyMacro } from '@core/factory';
import { parseMacroFile, sanitizeMacro, serializeMacroFile } from '@core/io';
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
  renameVariable,
  setEntryScript,
  stepDef,
  updateScriptInfo,
  updateVariable
} from '@core/project';
import type { ActionInstance, Connection, Macro, Params, Value, ValueType } from '@core/types';
import { validateMacro } from '@core/validate';
import { VirtualHost } from './helpers';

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
const loop = (count: number, body: Step[]): Step => ({ type: 'flow.loop', params: { mode: 'count', count, intervalMs: 0 }, body });
const ret: Step = { type: 'script.return' };

async function run(macro: Macro, host = new VirtualHost()): Promise<{ typed: string[]; result: RunResult; host: VirtualHost }> {
  const result = await runMacro(macro, host);
  return { typed: host.ops.filter((o) => o.startsWith('type ')).map((o) => o.slice(5)), result, host };
}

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
  it('runs only the main script', async () => {
    const { macro, id } = script(empty(), 'Other');
    let m = withSteps(macro, id, [type('"other"')]);
    m = withSteps(m, m.entry.id, [type('"main"')]);
    expect((await run(m)).typed).toEqual(['main']);
  });

  it('can be moved to another script without losing steps or calls', async () => {
    const { macro, id } = script(empty(), 'Other');
    let m = withSteps(macro, id, [type('"other"')]);
    m = withSteps(m, m.entry.id, [type('"main"')]);
    const oldEntry = m.entry.id;
    m = setEntryScript(m, id);
    expect(m.entry.name).toBe('Other');
    expect(m.scripts.map((s) => s.id)).toEqual([oldEntry]);
    expect((await run(m)).typed).toEqual(['other']);
    m = withSteps(m, id, [call(m, oldEntry)]);
    expect((await run(m)).typed).toEqual(['main']);
  });
});

describe('calls and variables', () => {
  it('passes inputs and returns outputs', async () => {
    const { macro } = doubler();
    expect(errorsOf(macro)).toEqual([]);
    expect((await run(macro)).typed).toEqual(['8']);
  });

  it('uses the default when an input is left empty and converts types', async () => {
    const { macro: base, id } = script(empty(), 'Say', { inputs: { word: ['text', 'hi'], n: ['number', 3] } });
    let m = withSteps(base, id, [type('word + n')]);
    m = withSteps(m, m.entry.id, [call(m, id), call(m, id, { word: '12', n: '"7"' })]);
    expect((await run(m)).typed).toEqual(['hi3', '127']);
  });

  it('keeps locals per call and shares shared variables', async () => {
    const { macro: base, id } = script(empty(), 'Count', { variables: { local: ['number', 0] } });
    let m = addVariable(base, null, 'variables', { name: 'total' }).macro;
    m = withSteps(m, id, [set('local', 'local + 1'), set('total', 'total + 1'), type('local + ":" + total')]);
    m = withSteps(m, m.entry.id, [loop(3, [call(m, id)])]);
    expect((await run(m)).typed).toEqual(['1:1', '1:2', '1:3']);
  });

  it('does not expose the locals of the caller', async () => {
    const { macro: base, id } = script(empty(), 'Peek');
    let m = addVariable(base, base.entry.id, 'variables', { name: 'secret' }).macro;
    m = withSteps(m, id, [type('secret')]);
    m = withSteps(m, m.entry.id, [call(m, id)]);
    expect(errorsOf(m).join()).toContain('secret');
    expect((await run(m)).result.status).toBe('error');
  });

  it('lets local variables hide shared ones', async () => {
    const { macro: base, id } = script(empty(), 'Shadow', { variables: { v: ['number', 5] } });
    let m = addVariable(base, null, 'variables', { name: 'v', value: 1 }).macro;
    m = withSteps(m, id, [set('v', 'v + 1'), type('v')]);
    m = withSteps(m, m.entry.id, [call(m, id), type('v')]);
    expect((await run(m)).typed).toEqual(['6', '1']);
  });

  it('keeps shared variables across repeats and resets locals', async () => {
    let m = addVariable(empty(), null, 'variables', { name: 'shared' }).macro;
    m = addVariable(m, m.entry.id, 'variables', { name: 'own' }).macro;
    m = withSteps(m, m.entry.id, [set('shared', 'shared + 1'), set('own', 'own + 1'), type('shared + "/" + own')]);
    m.settings = { repeat: 2, repeatDelayMs: 0 };
    expect((await run(m)).typed).toEqual(['1/1', '2/1']);
  });

  it('return ends the called script, even inside a loop, but not the caller', async () => {
    const { macro: base, id } = script(empty(), 'Early', { outputs: { r: ['text', ''] } });
    let m = withSteps(base, id, [set('r', '"done"'), loop(5, [type('"once"'), ret]), type('"never"')]);
    m = addVariable(m, m.entry.id, 'variables', { name: 'got', type: 'text' }).macro;
    m = withSteps(m, m.entry.id, [call(m, id, {}, { r: 'got' }), type('got')]);
    expect((await run(m)).typed).toEqual(['once', 'done']);
  });

  it('a stop step inside a script stops the macro', async () => {
    const { macro: base, id } = script(empty(), 'Halt');
    let m = withSteps(base, id, [{ type: 'flow.stop' }]);
    m = withSteps(m, m.entry.id, [call(m, id), type('"never"')]);
    expect((await run(m)).typed).toEqual([]);
  });

  it('a break inside a script does not leave the loop of the caller', async () => {
    const { macro: base, id } = script(empty(), 'Breaks');
    let m = withSteps(base, id, [{ type: 'flow.break' }]);
    m = withSteps(m, m.entry.id, [loop(3, [call(m, id), type('"x"')])]);
    expect((await run(m)).typed).toEqual(['x', 'x', 'x']);
  });

  it('evaluates variable conditions', async () => {
    let m = addVariable(empty(), 'main', 'variables', { name: 'n', value: 3 }).macro;
    m = withSteps(m, m.entry.id, [{ type: 'flow.if', params: { condition: { type: 'expr', expression: 'n > 2 and n < 4' } }, body: [type('"yes"')] }]);
    expect((await run(m)).typed).toEqual(['yes']);
  });

  it('limits computed numbers to the range of the parameter', async () => {
    const m = withSteps(empty(), 'main', [{ type: 'flow.wait', bindings: { ms: '0 - 50' } }]);
    const host = new VirtualHost();
    const before = host.time;
    expect((await run(m, host)).result.status).not.toBe('error');
    expect(host.time).toBe(before);
  });
});

describe('recursion and endless runs', () => {
  function cycle(): Macro {
    const a = script(empty(), 'A');
    const b = script(a.macro, 'B');
    let m = withSteps(b.macro, a.id, [call(b.macro, b.id)]);
    m = withSteps(m, b.id, [call(m, a.id)]);
    return withSteps(m, m.entry.id, [call(m, a.id)]);
  }

  it('reports the path before running', () => {
    expect(errorsOf(cycle()).join()).toContain('A → B → A');
  });

  it('is also stopped by the engine', async () => {
    const { result } = await run(cycle());
    expect(result.status).toBe('error');
    expect(result.error).toContain('Recursive call');
  });

  it('allows calling the same script twice in a row', async () => {
    const { macro, id } = script(empty(), 'Twice');
    let m = withSteps(macro, id, [type('"t"')]);
    m = withSteps(m, m.entry.id, [call(m, id), call(m, id)]);
    expect(errorsOf(m)).toEqual([]);
    expect((await run(m)).typed).toEqual(['t', 't']);
  });

  it('stays stoppable in an endless loop without waits', async () => {
    const controller = new AbortController();
    const host = Object.assign(new VirtualHost({ signal: controller.signal }), { yield: async () => controller.abort() });
    let m = addVariable(empty(), 'main', 'variables', { name: 'i' }).macro;
    m = withSteps(m, 'main', [{ type: 'flow.loop', params: { mode: 'forever', intervalMs: 0 }, body: [set('i', 'i + 1')] }]);
    m.actions[1].enabled = false;
    expect((await run(m, host)).result.status).toBe('stopped');
  });
});

describe('custom operations', () => {
  it('can be nested', async () => {
    const { macro, op } = doubler();
    const quad = script(macro, 'Quadruple', { kind: 'operation', inputs: { n: ['number', 1] }, outputs: { r: ['number', 0] } });
    let m = withSteps(quad.macro, quad.id, [call(quad.macro, op, { n: 'n' }, { twice: 'r' }), call(quad.macro, op, { n: 'r' }, { twice: 'r' })]);
    m = withSteps(m, m.entry.id, [call(m, quad.id, { n: '3' }, { r: 'x' }), type('x')]);
    expect(errorsOf(m)).toEqual([]);
    expect((await run(m)).typed).toEqual(['12']);
  });

  it('is stored once; edits and renames reach every reference', async () => {
    const { macro, op } = doubler();
    const other = script(macro, 'Other', { variables: { y: ['number', 0] } });
    let m = withSteps(other.macro, other.id, [call(other.macro, op, { n: '10' }, { twice: 'y' }), type('y')]);
    m = withSteps(m, m.entry.id, [call(m, op, { n: '4' }, { twice: 'x' }), type('x'), call(m, other.id)]);
    expect((await run(m)).typed).toEqual(['8', '20']);
    m = withSteps(m, op, [set('twice', 'n * 3')]);
    expect((await run(m)).typed).toEqual(['12', '30']);

    m = updateScriptInfo(m, op, { name: 'Triple' });
    const uses = callsOf(m, op);
    expect(uses.map((u) => stepDef(m, u.action).title)).toEqual(['Triple', 'Triple']);
    expect(m.operations).toHaveLength(1);
    expect(serializeMacroFile(m).split('"n * 3"')).toHaveLength(2);
  });

  it('reports calls to a deleted operation', async () => {
    const { macro, op } = doubler();
    const m = deleteScript(macro, op);
    expect(errorsOf(m)).toHaveLength(1);
    expect((await run(m)).result.status).toBe('error');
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
  it('updates every use, but not hidden or quoted names', async () => {
    const { macro, id } = script(empty(), 'Shadow', { variables: { v: ['number', 5] } });
    const shared = addVariable(macro, null, 'variables', { name: 'v', value: 1 });
    let m = withSteps(shared.macro, id, [type('v')]);
    m = withSteps(m, 'main', [set('v', 'v + 1'), type('"v" + v'), call(m, id)]);
    m = renameVariable(m, null, 'variables', shared.def.id, 'w');
    expect(errorsOf(m)).toEqual([]);
    expect(getScript(m, id)!.body.actions[0].bindings).toEqual({ text: 'v' });
    expect((await run(m)).typed).toEqual(['v2', '5']);
  });

  it('refuses invalid names', () => {
    const { macro, def } = addVariable(empty(), null, 'variables', { name: 'a' });
    expect(renameVariable(macro, null, 'variables', def.id, 'not valid')).toBe(macro);
    expect(updateVariable(macro, null, 'variables', def.id, { value: 4 }).variables[0].value).toBe(4);
  });
});

describe('files', () => {
  const png = { name: 'dot.png', mime: 'image/png', size: 3, data: 'AAAA' };

  it('round-trips the whole hierarchy', async () => {
    const m = sanitizeMacro(addAsset(doubler().macro, png).macro).macro;
    const { macro, warnings } = parseMacroFile(serializeMacroFile(m));
    expect(warnings).toEqual([]);
    for (const key of ['entry', 'scripts', 'operations', 'variables', 'assets', 'actions', 'connections'] as const) expect(macro[key]).toEqual(m[key]);
    expect((await run(macro)).typed).toEqual(['8']);
    // Saving and reopening from the library uses the plain object.
    const stored = sanitizeMacro(JSON.parse(JSON.stringify(m))).macro;
    expect(JSON.stringify(sanitizeMacro(stored).macro)).toBe(JSON.stringify(stored));
  });

  it('migrates version 1 files and keeps writing them for simple macros', async () => {
    const m = withSteps(empty(), 'main', [{ type: 'key.type', params: { text: 'old' } }]);
    const text = serializeMacroFile(m);
    const file = JSON.parse(text);
    expect(file.version).toBe(1);
    expect(file.macro).not.toHaveProperty('scripts');
    const { macro, warnings } = parseMacroFile(text);
    expect(warnings).toEqual([]);
    expect(macro.entry.name).toBe('Main');
    expect(macro.scripts).toEqual([]);
    expect((await run(macro)).typed).toEqual(['old']);
  });

  it('uses version 2 as soon as something needs it, and rejects newer files', () => {
    const file = JSON.parse(serializeMacroFile(doubler().macro));
    expect(file.version).toBe(2);
    expect(() => parseMacroFile(JSON.stringify({ ...file, version: 3 }))).toThrow();
  });

  it('repairs step ids used in two scripts and drops damaged assets', async () => {
    const { macro: base, id } = script(empty(), 'Copy');
    let m = withSteps(base, id, [type('"a"'), type('"b"')]);
    m = withSteps(m, 'main', [type('"c"'), type('"d"'), call(m, id)]);
    const raw = JSON.parse(JSON.stringify(m));
    const own = raw.scripts[0].actions.map((a: ActionInstance) => a.id);
    raw.scripts[0] = JSON.parse(JSON.stringify(raw.scripts[0]).replaceAll(own[0], raw.actions[0].id).replaceAll(own[1], raw.actions[1].id));
    raw.assets = [png, { ...png, name: 'bad.exe', mime: 'application/exe' }, { ...png, data: '%%%' }];
    const res = sanitizeMacro(raw);
    const ids = listScripts(res.macro).flatMap((s) => s.body.actions.map((a) => a.id));
    expect(new Set(ids).size).toBe(5);
    expect(res.macro.assets.map((a) => a.name)).toEqual(['dot.png']);
    expect((await run(res.macro)).typed).toEqual(['c', 'd', 'a', 'b']);
  });
});

describe('assets and debugging', () => {
  it('copies an image asset to the clipboard', async () => {
    const { macro, id } = addAsset(empty(), { name: 'dot.png', mime: 'image/png', size: 3, data: 'AAAA' });
    const m = withSteps(macro, 'main', [{ type: 'system.asset', params: { asset: id } }]);
    expect(errorsOf(m)).toEqual([]);
    expect((await run(m)).host.ops).toContain('clipboard image dot.png');
  });

  it('pauses inside a called script and shows its variables', async () => {
    const { macro, op } = doubler();
    const step = getScript(macro, op)!.body.actions[0].id;
    const pauses: PauseInfo[] = [];
    const debug: MacroDebugger = new MacroDebugger({
      breakpoints: [step],
      onPause: (info) => {
        pauses.push(info);
        queueMicrotask(() => debug.resume({ type: 'continue' }));
      }
    });
    await runMacro(macro, new VirtualHost(), { debug });
    expect(pauses).toHaveLength(1);
    expect(pauses[0].calls).toEqual(['main', op]);
    expect(pauses[0].variables).toEqual([
      { name: 'n', value: 4, shared: false },
      { name: 'twice', value: 0, shared: false }
    ]);
  });
});
