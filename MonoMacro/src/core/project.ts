/**
 * Macro hierarchy: the main script, additional scripts, custom operations,
 * variables and assets (pure TypeScript).
 *
 * The body of the main script is stored on the macro itself. Scripts and
 * custom operations have a body of the same shape, so every editing operation
 * works on them through `focusScript` / `commitScript`. Calls refer to their
 * target by id: a definition exists once and edits reach every call.
 */
import { CALL_OPERATION, CALL_SCRIPT } from './actions/script';
import { literalExpression, renameInExpression, variableNameError } from './expressions';
import { getDef } from './flow';
import { newId } from './ids';
import { createAction } from './ops';
import type { ActionDefinition, ActionInstance, Macro, MacroAsset, MacroScript, ScriptBody, ScriptInfo, Value, ValueType, VariableDef } from './types';
import { isRecord, toStr, truncate } from './util';

export type ScriptKind = 'entry' | 'script' | 'operation';
export type VariableList = 'inputs' | 'outputs' | 'variables';

export const DEFAULT_ENTRY_ID = 'main';
export const MAX_NAME = 60;

export function emptyBody(): ScriptBody {
  return { actions: [], connections: [], groups: [], view: { advanced: { panX: 48, panY: 48, zoom: 1 } } };
}

export function emptyScriptInfo(id: string, name: string): ScriptInfo {
  return { id, name, description: '', inputs: [], outputs: [], variables: [] };
}

export function emptyProject(): Pick<Macro, 'entry' | 'scripts' | 'operations' | 'variables' | 'assets'> {
  return { entry: emptyScriptInfo(DEFAULT_ENTRY_ID, 'Main'), scripts: [], operations: [], variables: [], assets: [] };
}

/* -------------------------------------------------------------------------- */
/* Lookup                                                                     */
/* -------------------------------------------------------------------------- */

export interface ScriptRef {
  kind: ScriptKind;
  info: ScriptInfo;
  body: ScriptBody;
}

/** Main script first, then scripts, then custom operations. */
export function listScripts(macro: Macro): ScriptRef[] {
  return [
    { kind: 'entry', info: macro.entry, body: macro },
    ...macro.scripts.map((s): ScriptRef => ({ kind: 'script', info: s, body: s })),
    ...macro.operations.map((s): ScriptRef => ({ kind: 'operation', info: s, body: s }))
  ];
}

export function getScript(macro: Macro, id: string): ScriptRef | null {
  return listScripts(macro).find((s) => s.info.id === id) ?? null;
}

/** The script that contains a step. */
export function scriptOfNode(macro: Macro, nodeId: string): ScriptRef | null {
  return listScripts(macro).find((s) => s.body.actions.some((a) => a.id === nodeId)) ?? null;
}

export function countSteps(macro: Macro): number {
  return listScripts(macro).reduce((n, s) => n + s.body.actions.length, 0);
}

/* -------------------------------------------------------------------------- */
/* Editing a script body                                                      */
/* -------------------------------------------------------------------------- */

/** The macro as seen while editing one script: `actions` & co. are those of the script. */
export function focusScript(macro: Macro, id: string): Macro {
  const ref = getScript(macro, id);
  if (!ref || ref.kind === 'entry') return macro;
  const { actions, connections, groups, view } = ref.body;
  return { ...macro, actions, connections, groups, view };
}

/** Writes an edited focused macro back. `macro` is the document it was focused from. */
export function commitScript(macro: Macro, id: string, focused: Macro): Macro {
  if (id === macro.entry.id) return focused;
  const { actions, connections, groups, view } = focused;
  const put = (s: MacroScript): MacroScript => (s.id === id ? { ...s, actions, connections, groups, view } : s);
  return {
    ...focused,
    actions: macro.actions,
    connections: macro.connections,
    groups: macro.groups,
    view: macro.view,
    scripts: focused.scripts.map(put),
    operations: focused.operations.map(put)
  };
}

export function updateScriptInfo(macro: Macro, id: string, patch: Partial<Omit<ScriptInfo, 'id'>>): Macro {
  if (id === macro.entry.id) return { ...macro, entry: { ...macro.entry, ...patch } };
  const put = (s: MacroScript): MacroScript => (s.id === id ? { ...s, ...patch } : s);
  return { ...macro, scripts: macro.scripts.map(put), operations: macro.operations.map(put) };
}

/* -------------------------------------------------------------------------- */
/* Creating, copying, removing and organising                                 */
/* -------------------------------------------------------------------------- */

function uniqueName(base: string, taken: string[], separator = ' '): string {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}${separator}${n}`.toLowerCase())) return `${base}${separator}${n}`;
}

function scriptNames(macro: Macro, exceptId?: string): string[] {
  return listScripts(macro)
    .filter((s) => s.info.id !== exceptId)
    .map((s) => s.info.name);
}

/** Why a script or operation cannot get this name, or null. */
export function scriptNameError(macro: Macro, name: string, exceptId?: string): string | null {
  const clean = name.trim();
  if (!clean) return 'Enter a name.';
  if (scriptNames(macro, exceptId).some((n) => n.toLowerCase() === clean.toLowerCase())) return 'This name is already used in this macro.';
  return null;
}

export function addScript(macro: Macro, kind: 'script' | 'operation', name?: string): { macro: Macro; id: string } {
  const isScript = kind === 'script';
  const id = newId(isScript ? 's' : 'o');
  const clean = uniqueName(name?.trim().slice(0, MAX_NAME) || (isScript ? 'Script' : 'Operation'), scriptNames(macro));
  const script: MacroScript = { ...emptyScriptInfo(id, clean), ...emptyBody() };
  return { macro: isScript ? { ...macro, scripts: [...macro.scripts, script] } : { ...macro, operations: [...macro.operations, script] }, id };
}

export function duplicateScript(macro: Macro, id: string): { macro: Macro; id: string } {
  const ref = getScript(macro, id);
  if (!ref) return { macro, id };
  const { macro: next, id: copyId } = addScript(macro, ref.kind === 'operation' ? 'operation' : 'script', `${ref.info.name} copy`);
  const ids = new Map(ref.body.actions.map((a) => [a.id, newId('a')]));
  const groupIds = new Map(ref.body.groups.map((g) => [g.id, newId('g')]));
  const { description, inputs, outputs, variables } = structuredClone(ref.info);
  const copied = updateScriptInfo(next, copyId, { description, inputs, outputs, variables });
  const body = {
    actions: ref.body.actions.map((a) => ({ ...structuredClone(a), id: ids.get(a.id) as string, groupId: a.groupId ? (groupIds.get(a.groupId) ?? null) : null })),
    connections: ref.body.connections.map((c) => {
      const from = ids.get(c.from) ?? c.from;
      return { id: `${from}:${c.fromPort}`, from, fromPort: c.fromPort, to: ids.get(c.to) ?? c.to };
    }),
    groups: ref.body.groups.map((g) => ({ ...g, id: groupIds.get(g.id) as string })),
    view: structuredClone(ref.body.view)
  };
  return { macro: commitScript(copied, copyId, { ...focusScript(copied, copyId), ...body }), id: copyId };
}

/** Removes a script or custom operation. The main script always stays. Calls to it are kept and reported as errors. */
export function deleteScript(macro: Macro, id: string): Macro {
  if (id === macro.entry.id) return macro;
  return { ...macro, scripts: macro.scripts.filter((s) => s.id !== id), operations: macro.operations.filter((s) => s.id !== id) };
}

/** Makes a script the entry point; the previous main script takes its place in the list. */
export function setEntryScript(macro: Macro, id: string): Macro {
  const index = macro.scripts.findIndex((s) => s.id === id);
  if (index < 0) return macro;
  const { actions, connections, groups, view, ...info } = macro.scripts[index];
  const previous: MacroScript = { ...macro.entry, actions: macro.actions, connections: macro.connections, groups: macro.groups, view: macro.view };
  return { ...macro, entry: info, actions, connections, groups, view, scripts: macro.scripts.map((s, i) => (i === index ? previous : s)) };
}

function shift<T extends { id: string }>(list: T[], id: string, delta: -1 | 1): T[] {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0 || !list[i + delta]) return list;
  const next = [...list];
  [next[i], next[i + delta]] = [next[i + delta], next[i]];
  return next;
}

/** Moves a script, custom operation or asset up or down within its section. */
export function moveItem(macro: Macro, id: string, delta: -1 | 1): Macro {
  return { ...macro, scripts: shift(macro.scripts, id, delta), operations: shift(macro.operations, id, delta), assets: shift(macro.assets, id, delta) };
}

/* -------------------------------------------------------------------------- */
/* Calls                                                                      */
/* -------------------------------------------------------------------------- */

export function isCall(action: Pick<ActionInstance, 'type'>): boolean {
  return action.type === CALL_SCRIPT || action.type === CALL_OPERATION;
}

export function callTarget(action: ActionInstance): string {
  return toStr(action.params.target, '');
}

/** `args` or `results` of a call as a clean string map. */
export function callMap(action: ActionInstance, key: 'args' | 'results'): Record<string, string> {
  const raw = action.params[key];
  const out: Record<string, string> = {};
  if (isRecord(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v.trim()) out[k] = v;
  return out;
}

/** Identifies a library entry; calls carry their target, e.g. `custom.run:o_123`. */
export function callSpec(kind: ScriptKind, id: string): string {
  return `${kind === 'operation' ? CALL_OPERATION : CALL_SCRIPT}:${id}`;
}

export function createStep(spec: string): ActionInstance {
  const at = spec.indexOf(':');
  const action = createAction(at < 0 ? spec : spec.slice(0, at));
  if (at >= 0) action.params = { ...action.params, target: spec.slice(at + 1) };
  return action;
}

/** Path of names from `fromId` to `toId` through enabled calls, or null when it is not reachable. */
function callPath(macro: Macro, fromId: string, toId: string): string[] | null {
  const seen = new Set<string>();
  const visit = (id: string): string[] | null => {
    const ref = getScript(macro, id);
    if (!ref) return null;
    if (id === toId) return [ref.info.name];
    if (seen.has(id)) return null;
    seen.add(id);
    for (const a of ref.body.actions) {
      if (!a.enabled || !isCall(a)) continue;
      const rest = visit(callTarget(a));
      if (rest) return [ref.info.name, ...rest];
    }
    return null;
  };
  return visit(fromId);
}

/** When calling `targetId` from `callerId` would lead back to the caller: the names along the way. */
export function recursionPath(macro: Macro, callerId: string, targetId: string): string[] | null {
  const path = callPath(macro, targetId, callerId);
  const caller = getScript(macro, callerId);
  return path && caller ? [caller.info.name, ...path] : null;
}

/** Ids of the main script and everything it can call. */
export function reachableScripts(macro: Macro): Set<string> {
  const seen = new Set<string>();
  const stack = [macro.entry.id];
  while (stack.length) {
    const ref = getScript(macro, stack.pop() as string);
    if (!ref || seen.has(ref.info.id)) continue;
    seen.add(ref.info.id);
    for (const a of ref.body.actions) if (a.enabled && isCall(a)) stack.push(callTarget(a));
  }
  return seen;
}

export interface Usage {
  script: ScriptRef;
  action: ActionInstance;
}

function findSteps(macro: Macro, test: (a: ActionInstance) => boolean): Usage[] {
  return listScripts(macro).flatMap((script) => script.body.actions.filter(test).map((action) => ({ script, action })));
}

/** Steps that call a script or custom operation. */
export function callsOf(macro: Macro, id: string): Usage[] {
  return findSteps(macro, (a) => isCall(a) && callTarget(a) === id);
}

/* -------------------------------------------------------------------------- */
/* Variables                                                                  */
/* -------------------------------------------------------------------------- */

export interface ScopedVariable {
  def: VariableDef;
  scope: 'input' | 'output' | 'local' | 'shared';
}

/** Variables visible in a script. Its own variables hide shared ones of the same name. */
export function variablesInScope(macro: Macro, info: ScriptInfo): ScopedVariable[] {
  const own: ScopedVariable[] = [
    ...info.inputs.map((def): ScopedVariable => ({ def, scope: 'input' })),
    ...info.outputs.map((def): ScopedVariable => ({ def, scope: 'output' })),
    ...info.variables.map((def): ScopedVariable => ({ def, scope: 'local' }))
  ];
  const names = new Set(own.map((v) => v.def.name));
  return [...own, ...macro.variables.filter((def) => !names.has(def.name)).map((def): ScopedVariable => ({ def, scope: 'shared' }))];
}

export function defaultValue(type: ValueType): Value {
  return type === 'number' ? 0 : type === 'text' ? '' : false;
}

/** Variable lists of a scope. `scriptId` null means the shared variables. */
function listOf(macro: Macro, scriptId: string | null, list: VariableList): VariableDef[] {
  return scriptId === null ? macro.variables : (getScript(macro, scriptId)?.info[list] ?? []);
}

function withList(macro: Macro, scriptId: string | null, list: VariableList, defs: VariableDef[]): Macro {
  return scriptId === null ? { ...macro, variables: defs } : updateScriptInfo(macro, scriptId, { [list]: defs });
}

function namesInScope(macro: Macro, scriptId: string | null, exceptId?: string): string[] {
  const info = scriptId === null ? null : getScript(macro, scriptId)?.info;
  const defs = info ? [...info.inputs, ...info.outputs, ...info.variables] : macro.variables;
  return defs.filter((d) => d.id !== exceptId).map((d) => d.name);
}

/** Why a variable cannot get this name, or null. */
export function variableError(macro: Macro, scriptId: string | null, name: string, exceptId?: string): string | null {
  return variableNameError(name) ?? (namesInScope(macro, scriptId, exceptId).includes(name) ? `"${name}" already exists here.` : null);
}

export function addVariable(macro: Macro, scriptId: string | null, list: VariableList, init: Partial<Omit<VariableDef, 'id'>> = {}): { macro: Macro; def: VariableDef } {
  const base = init.name ?? (list === 'inputs' ? 'input' : list === 'outputs' ? 'result' : 'value');
  const type = init.type ?? 'number';
  const def: VariableDef = { id: newId('v'), name: uniqueName(base, namesInScope(macro, scriptId), ''), type, value: init.value ?? defaultValue(type) };
  return { macro: withList(macro, scriptId, list, [...listOf(macro, scriptId, list), def]), def };
}

export function updateVariable(macro: Macro, scriptId: string | null, list: VariableList, id: string, patch: Partial<Pick<VariableDef, 'type' | 'value'>>): Macro {
  return withList(
    macro,
    scriptId,
    list,
    listOf(macro, scriptId, list).map((d) => (d.id === id ? { ...d, ...patch } : d))
  );
}

export function removeVariable(macro: Macro, scriptId: string | null, list: VariableList, id: string): Macro {
  return withList(
    macro,
    scriptId,
    list,
    listOf(macro, scriptId, list).filter((d) => d.id !== id)
  );
}

/** Renames a variable together with every place that uses it. */
export function renameVariable(macro: Macro, scriptId: string | null, list: VariableList, id: string, name: string): Macro {
  const from = listOf(macro, scriptId, list).find((d) => d.id === id)?.name;
  if (!from || from === name || variableError(macro, scriptId, name, id)) return macro;
  let next = withList(
    macro,
    scriptId,
    list,
    listOf(macro, scriptId, list).map((d) => (d.id === id ? { ...d, name } : d))
  );
  for (const ref of listScripts(macro)) {
    const inScope = scriptId === null ? !namesInScope(macro, ref.info.id).includes(from) : ref.info.id === scriptId;
    if (!inScope) continue;
    const focused = focusScript(next, ref.info.id);
    next = commitScript(next, ref.info.id, { ...focused, actions: focused.actions.map((a) => renameInAction(a, from, name)) });
  }
  return next;
}

function mapValues(map: Record<string, string>, fn: (v: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, fn(v)]));
}

function renameInAction(action: ActionInstance, from: string, to: string): ActionInstance {
  const expr = (src: string): string => renameInExpression(src, from, to);
  const variable = (name: string): string => (name === from ? to : name);
  const params = { ...action.params };
  for (const field of getDef(action.type).params) {
    const v = params[field.key];
    if (field.type === 'expression' && typeof v === 'string') params[field.key] = expr(v);
    else if (field.type === 'variable' && typeof v === 'string') params[field.key] = variable(v);
    else if (field.type === 'condition' && isRecord(v) && typeof v.expression === 'string') params[field.key] = { ...v, expression: expr(v.expression) };
  }
  if (isCall(action)) {
    params.args = mapValues(callMap(action, 'args'), expr);
    params.results = mapValues(callMap(action, 'results'), variable);
  }
  return { ...action, params, ...(action.bindings ? { bindings: mapValues(action.bindings, expr) } : {}) };
}

/** Switches a parameter between its fixed value and an expression (null removes the expression). */
export function setBinding(macro: Macro, actionId: string, key: string, source: string | null): Macro {
  return {
    ...macro,
    actions: macro.actions.map((a) => {
      if (a.id !== actionId) return a;
      const { bindings, ...rest } = a;
      const next = { ...bindings };
      if (source === null) delete next[key];
      else next[key] = source;
      return Object.keys(next).length > 0 ? { ...rest, bindings: next } : rest;
    })
  };
}

/** Starting expression for a parameter that becomes computed: its current value. */
export function bindingFor(value: unknown): string {
  return typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean' ? literalExpression(value) : '0';
}

/* -------------------------------------------------------------------------- */
/* Assets                                                                     */
/* -------------------------------------------------------------------------- */

export const ASSET_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json'
};
/** Assets are part of the macro file, so their size is limited. */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
export const MAX_ASSETS_BYTES = 10 * 1024 * 1024;

export function assetBytes(macro: Macro): number {
  return macro.assets.reduce((n, a) => n + a.size, 0);
}

export function addAsset(macro: Macro, asset: Omit<MacroAsset, 'id'>): { macro: Macro; id: string } {
  if (!Object.values(ASSET_TYPES).includes(asset.mime)) throw new Error('Only PNG, JPEG, TXT, MD, CSV and JSON files can be added.');
  if (asset.size > MAX_ASSET_BYTES) throw new Error('Files can be at most 2 MB.');
  if (assetBytes(macro) + asset.size > MAX_ASSETS_BYTES) throw new Error('The assets of a macro can be at most 10 MB in total.');
  const id = newId('x');
  const name = uniqueName(
    asset.name.trim().slice(0, MAX_NAME) || 'Asset',
    macro.assets.map((a) => a.name)
  );
  return { macro: { ...macro, assets: [...macro.assets, { ...asset, id, name }] }, id };
}

export function assetNameError(macro: Macro, name: string, exceptId?: string): string | null {
  const clean = name.trim();
  if (!clean) return 'Enter a name.';
  return macro.assets.some((a) => a.id !== exceptId && a.name.toLowerCase() === clean.toLowerCase()) ? 'An asset with this name already exists.' : null;
}

export function renameAsset(macro: Macro, id: string, name: string): Macro {
  return { ...macro, assets: macro.assets.map((a) => (a.id === id ? { ...a, name } : a)) };
}

export function deleteAsset(macro: Macro, id: string): Macro {
  return { ...macro, assets: macro.assets.filter((a) => a.id !== id) };
}

/** Steps that use an asset. */
export function assetUses(macro: Macro, id: string): Usage[] {
  return findSteps(macro, (a) => getDef(a.type).params.some((f) => f.type === 'asset' && a.params[f.key] === id));
}

/* -------------------------------------------------------------------------- */
/* Presentation                                                               */
/* -------------------------------------------------------------------------- */

/** Definition of a step with everything that depends on the macro filled in: called script, computed values, asset names. */
export function stepDef(macro: Macro, action: ActionInstance): ActionDefinition {
  const def = getDef(action.type);
  if (def.role === 'call') {
    const target = getScript(macro, callTarget(action))?.info;
    if (!target) return { ...def, summary: () => 'The called script no longer exists' };
    const args = callMap(action, 'args');
    const results = callMap(action, 'results');
    const given = target.inputs.map((i) => `${i.name} = ${args[i.id] ?? literalExpression(i.value)}`).join(', ');
    const taken = target.outputs.flatMap((o) => (results[o.id] ? [`${results[o.id]} = ${o.name}`] : [])).join(', ');
    return {
      ...def,
      title: target.name,
      description: target.description || def.description,
      summary: () => truncate(`${def.title}${given ? ` · ${given}` : ''}${taken ? ` → ${taken}` : ''}`, 160)
    };
  }
  if (action.type === 'system.asset') {
    const asset = macro.assets.find((a) => a.id === action.params.asset);
    return { ...def, summary: () => (asset ? `Copy ${asset.name} to clipboard` : 'No asset selected') };
  }
  const bound = Object.entries(action.bindings ?? {});
  if (bound.length === 0) return def;
  const label = (key: string): string => def.params.find((f) => f.key === key)?.label ?? key;
  return { ...def, summary: () => truncate(`${def.title} · ${bound.map(([k, src]) => `${label(k)} = ${src}`).join(', ')}`, 160) };
}

export function stepTitle(macro: Macro, action: ActionInstance): string {
  return action.label?.trim() || stepDef(macro, action).title;
}

/** Step id → title for all scripts; steps outside the main script are prefixed with their script. */
export function stepLabels(macro: Macro): Map<string, string> {
  return new Map(
    listScripts(macro).flatMap((s) => s.body.actions.map((a): [string, string] => [a.id, s.kind === 'entry' ? stepTitle(macro, a) : `${s.info.name} › ${stepTitle(macro, a)}`]))
  );
}

/** True when the macro uses anything that format version 1 cannot store. */
export function needsFormat2(macro: Macro): boolean {
  const { entry } = macro;
  return (
    macro.scripts.length + macro.operations.length + macro.variables.length + macro.assets.length + entry.inputs.length + entry.outputs.length + entry.variables.length > 0 ||
    entry.name !== 'Main' ||
    entry.description !== '' ||
    macro.actions.some(
      (a) =>
        a.bindings ||
        ['script.', 'custom.', 'var.'].some((p) => a.type.startsWith(p)) ||
        a.type === 'system.asset' ||
        (isRecord(a.params.condition) && a.params.condition.type === 'expr')
    )
  );
}
