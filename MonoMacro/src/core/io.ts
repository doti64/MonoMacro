/**
 * MonoMacro file format (`.mmacro`) — serialisation, validation and migration.
 * See docs/FILE_FORMAT.md for the documented format.
 */
import { registerBuiltinActions, getAction } from './actions';
import { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON, isValidMacroIcon } from './icons';
import { newId, nowIso } from './ids';
import { normalizeFlow, getDef } from './flow';
import { defaultValue, DEFAULT_ENTRY_ID, emptyProject, MAX_ASSET_BYTES, MAX_ASSETS_BYTES, MAX_NAME, ASSET_TYPES, needsFormat2 } from './project';
import { toNumeric, truthy, variableNameError } from './expressions';
import {
  FILE_FORMAT,
  FILE_VERSION,
  type ActionInstance,
  type Connection,
  type Macro,
  type MacroAsset,
  type MacroFileEnvelope,
  type MacroGroup,
  type MacroScript,
  type Params,
  type ScriptBody,
  type ScriptInfo,
  type Value,
  type ValueType,
  type VariableDef
} from './types';
import { clamp, isRecord, normalizeTag, toStr } from './util';
import { normalizeHexColor } from './conditions';

registerBuiltinActions();

export class MacroFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MacroFormatError';
  }
}

/**
 * Writes a macro file. Macros that only use what version 1 knows are still
 * written as version 1, so older versions of MonoMacro can open them.
 */
export function serializeMacroFile(macro: Macro, exportedAt: string = nowIso()): string {
  let version: number = FILE_VERSION;
  let content: Partial<Macro> = macro;
  if (!needsFormat2(macro)) {
    const { entry: _entry, scripts: _scripts, operations: _operations, variables: _variables, assets: _assets, ...rest } = macro;
    version = 1;
    content = rest;
  }
  const envelope: MacroFileEnvelope = {
    format: FILE_FORMAT,
    version,
    app: 'MonoMacro 1.0.0',
    exportedAt,
    macro: content as Macro
  };
  return JSON.stringify(envelope, null, 2);
}

export function safeFileName(name: string, fallback = 'macro'): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  return cleaned || fallback;
}

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/* -------------------------------------------------------------------------- */
/* Migrations                                                                 */
/* -------------------------------------------------------------------------- */

/** Upgrades raw macro data from version N to N + 1. */
const MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {
  // Version 2 added scripts, custom operations, variables and assets. The
  // steps of a version 1 macro become its main script and stay where they are.
  1: (raw) => ({ ...raw, ...emptyProject() })
};

/** Data in the library has no version number; it is recognised by its content. */
function migrate(raw: Record<string, unknown>, version: number = isRecord(raw.entry) ? 2 : 1): Record<string, unknown> {
  let data = raw;
  for (let v = version; v < FILE_VERSION; v++) data = MIGRATIONS[v](data);
  return data;
}

export interface SanitizeResult {
  macro: Macro;
  warnings: string[];
}

/* -------------------------------------------------------------------------- */
/* Parts of a macro                                                           */
/* -------------------------------------------------------------------------- */

/** Steps of one script. `seenActions` is shared by all scripts so that step ids stay unique in the macro. */
function sanitizeBody(raw: Record<string, unknown>, seenActions: Set<string>, warnings: string[]): ScriptBody {
  const viewRaw = isRecord(raw.view) && isRecord(raw.view.advanced) ? raw.view.advanced : {};

  /* ---- Groups ---- */
  const groups: MacroGroup[] = [];
  const seenGroups = new Set<string>();
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups) {
      if (!isRecord(g)) continue;
      const gid = typeof g.id === 'string' && g.id ? g.id : newId('g');
      if (seenGroups.has(gid)) continue;
      seenGroups.add(gid);
      groups.push({
        id: gid,
        title: (typeof g.title === 'string' && g.title.trim() ? g.title.trim() : 'Group').slice(0, 60),
        color: normalizeHexColor(g.color, '#4f8cff'),
        collapsedSimple: g.collapsedSimple === true,
        collapsedAdvanced: g.collapsedAdvanced === true
      });
    }
  }

  /* ---- Actions ---- */
  const rawActions = Array.isArray(raw.actions) ? raw.actions : [];
  const actions: ActionInstance[] = [];
  const ownIds = new Set<string>();
  /** Ids that were changed because another script already uses them. */
  const renamed = new Map<string, string>();
  const groupIds = new Set(groups.map((g) => g.id));
  let unknownTypes = 0;
  let fixedIds = 0;

  (rawActions as unknown[]).forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`Skipped action #${index + 1}: not an object.`);
      return;
    }
    const type = toStr(entry.type, '').trim();
    if (!type) {
      warnings.push(`Skipped action #${index + 1}: missing type.`);
      return;
    }
    let aid = typeof entry.id === 'string' && entry.id ? entry.id : newId('a');
    if (seenActions.has(aid)) {
      const fresh = newId('a');
      if (!ownIds.has(aid)) renamed.set(aid, fresh);
      aid = fresh;
      fixedIds += 1;
    }
    ownIds.add(aid);
    seenActions.add(aid);

    const def = getAction(type);
    if (!def) unknownTypes += 1;
    const params: Params = { ...(def ? def.defaults() : {}) };
    const rawParams = isRecord(entry.params) ? entry.params : {};
    for (const [k, v] of Object.entries(rawParams)) params[k] = v;

    const posRaw = isRecord(entry.pos) ? entry.pos : {};
    const gid = typeof entry.groupId === 'string' && groupIds.has(entry.groupId) ? entry.groupId : null;
    const action: ActionInstance = {
      id: aid,
      type,
      params,
      enabled: entry.enabled !== false,
      order: num(entry.order, index),
      pos: { x: num(posRaw.x, 80 + (index % 4) * 40), y: num(posRaw.y, 80 + index * 40) },
      collapsed: entry.collapsed === true,
      groupId: gid
    };
    if (typeof entry.label === 'string' && entry.label.trim()) action.label = entry.label.trim().slice(0, 120);
    if (typeof entry.note === 'string' && entry.note.trim()) action.note = entry.note.slice(0, 5000);
    if (isRecord(entry.bindings)) {
      const bindings = Object.entries(entry.bindings).filter((b): b is [string, string] => typeof b[1] === 'string');
      if (bindings.length > 0) action.bindings = Object.fromEntries(bindings);
    }
    actions.push(action);
  });

  if (fixedIds > 0) warnings.push(`Re-assigned ${fixedIds} duplicate action id(s).`);
  if (unknownTypes > 0) warnings.push(`${unknownTypes} step(s) use action types that are not installed. They are kept but will fail if executed.`);

  /* ---- Connections ---- */
  const actionById = new Map(actions.map((a) => [a.id, a]));
  const rawConnections = Array.isArray(raw.connections) ? raw.connections : [];
  const usedOutputs = new Set<string>(); // `${from}:${fromPort}`
  const usedInputs = new Set<string>();
  const keptConnections: Connection[] = [];
  let droppedConnections = 0;
  for (const c of rawConnections as unknown[]) {
    if (!isRecord(c)) {
      droppedConnections += 1;
      continue;
    }
    const from = renamed.get(toStr(c.from, '')) ?? toStr(c.from, '');
    const fromPort = toStr(c.fromPort, '');
    const to = renamed.get(toStr(c.to, '')) ?? toStr(c.to, '');
    const fromAction = actionById.get(from);
    const toAction = actionById.get(to);
    if (!fromAction || !toAction || from === to) {
      droppedConnections += 1;
      continue;
    }
    const def = getDef(fromAction.type);
    if (!def.outputs.some((o) => o.id === fromPort)) {
      droppedConnections += 1;
      continue;
    }
    const key = `${from}:${fromPort}`;
    if (usedOutputs.has(key) || usedInputs.has(to)) {
      droppedConnections += 1;
      continue;
    }
    usedOutputs.add(key);
    usedInputs.add(to);
    keptConnections.push({ id: key, from, fromPort, to });
  }
  if (droppedConnections > 0) warnings.push(`Removed ${droppedConnections} invalid or conflicting connection(s).`);

  // Let the flow normaliser produce the canonical structure. It also drops
  // connections that would create cycles or duplicate ports.
  const flow = normalizeFlow({ actions, connections: keptConnections });
  // Drop group references to groups that ended up empty.
  const usedGroups = new Set(flow.actions.map((a) => a.groupId).filter(Boolean));
  return {
    actions: flow.actions,
    connections: flow.connections,
    groups: groups.filter((g) => usedGroups.has(g.id)),
    view: {
      advanced: {
        panX: num(viewRaw.panX, 48),
        panY: num(viewRaw.panY, 48),
        zoom: clamp(num(viewRaw.zoom, 1), 0.25, 3)
      }
    }
  };
}

function sanitizeScriptInfo(raw: Record<string, unknown>, freshId: string, fallback: string, seen: Set<string>, warnings: string[]): ScriptInfo {
  const wanted = toStr(raw.id, '').trim();
  const id = wanted && !seen.has(wanted) ? wanted : seen.has(freshId) ? newId('s') : freshId;
  if (wanted && wanted !== id) warnings.push('Re-assigned a duplicate script id.');
  seen.add(id);
  const names = new Set<string>();
  return {
    id,
    name: toStr(raw.name, '').trim().slice(0, MAX_NAME) || fallback,
    description: toStr(raw.description, '').slice(0, 5000),
    inputs: sanitizeVariables(raw.inputs, names, warnings),
    outputs: sanitizeVariables(raw.outputs, names, warnings),
    variables: sanitizeVariables(raw.variables, names, warnings)
  };
}

function sanitizeValue(value: unknown, type: ValueType): Value {
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean') return defaultValue(type);
  if (type === 'text') return String(value);
  if (type === 'boolean') return truthy(value);
  try {
    return toNumeric(value);
  } catch {
    return 0;
  }
}

function sanitizeVariables(raw: unknown, names: Set<string>, warnings: string[]): VariableDef[] {
  const out: VariableDef[] = [];
  const ids = new Set<string>();
  for (const v of Array.isArray(raw) ? raw : []) {
    if (!isRecord(v)) continue;
    const name = toStr(v.name, '');
    if (variableNameError(name) || names.has(name)) {
      warnings.push(`Removed variable "${name}": the name is invalid or used twice.`);
      continue;
    }
    names.add(name);
    const wanted = toStr(v.id, '');
    const id = wanted && !ids.has(wanted) ? wanted : newId('v');
    ids.add(id);
    const type: ValueType = v.type === 'text' || v.type === 'boolean' ? v.type : 'number';
    out.push({ id, name, type, value: sanitizeValue(v.value, type) });
  }
  return out;
}

function sanitizeAssets(raw: unknown, warnings: string[]): MacroAsset[] {
  const out: MacroAsset[] = [];
  const ids = new Set<string>();
  let total = 0;
  for (const a of Array.isArray(raw) ? raw : []) {
    if (!isRecord(a)) continue;
    const name = toStr(a.name, '').trim().slice(0, MAX_NAME) || 'Asset';
    const data = toStr(a.data, '');
    const mime = toStr(a.mime, '');
    const size = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    const valid = Object.values(ASSET_TYPES).includes(mime) && data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data);
    if (!valid || size > MAX_ASSET_BYTES || total + size > MAX_ASSETS_BYTES) {
      warnings.push(`Removed asset "${name}": ${valid ? 'it is too large' : 'its data is damaged or of an unsupported type'}.`);
      continue;
    }
    total += size;
    const wanted = toStr(a.id, '');
    const id = wanted && !ids.has(wanted) ? wanted : newId('x');
    ids.add(id);
    out.push({ id, name, mime, size, data });
  }
  return out;
}

/** Validates and normalises an untrusted macro object. Throws MacroFormatError when unusable. */
export function sanitizeMacro(input: unknown, version?: number): SanitizeResult {
  const warnings: string[] = [];
  if (!isRecord(input)) throw new MacroFormatError('The macro data is not an object.');
  if (!Array.isArray(input.actions)) throw new MacroFormatError('The macro has no "actions" list.');
  const raw = migrate(input, version);

  const now = nowIso();
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId('m');
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : 'Imported macro';

  const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
  const tags: string[] = [];
  for (const t of rawTags) {
    if (typeof t !== 'string') continue;
    const n = normalizeTag(t);
    if (n && !tags.includes(n)) tags.push(n);
    if (tags.length >= 12) break;
  }

  const settingsRaw = isRecord(raw.settings) ? raw.settings : {};
  const statsRaw = isRecord(raw.stats) ? raw.stats : {};

  const seenActions = new Set<string>();
  const seenScripts = new Set<string>();
  const body = sanitizeBody(raw, seenActions, warnings);
  const scripts = (list: unknown, prefix: 's' | 'o', fallback: string): MacroScript[] =>
    (Array.isArray(list) ? list : []).filter(isRecord).map((s) => ({
      ...sanitizeScriptInfo(s, newId(prefix), fallback, seenScripts, warnings),
      ...sanitizeBody(s, seenActions, warnings)
    }));
  const project = {
    entry: sanitizeScriptInfo(isRecord(raw.entry) ? raw.entry : {}, DEFAULT_ENTRY_ID, 'Main', seenScripts, warnings),
    scripts: scripts(raw.scripts, 's', 'Script'),
    operations: scripts(raw.operations, 'o', 'Operation'),
    variables: sanitizeVariables(raw.variables, new Set(), warnings),
    assets: sanitizeAssets(raw.assets, warnings)
  };

  const macro: Macro = {
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 5000) : '',
    icon: isValidMacroIcon(raw.icon) ? raw.icon : DEFAULT_MACRO_ICON,
    iconColor: normalizeHexColor(raw.iconColor, DEFAULT_MACRO_COLOR),
    tags,
    folderId: typeof raw.folderId === 'string' ? raw.folderId : null,
    favorite: raw.favorite === true,
    createdAt: isIsoDate(raw.createdAt) ? raw.createdAt : now,
    updatedAt: isIsoDate(raw.updatedAt) ? raw.updatedAt : now,
    settings: {
      repeat: clamp(Math.round(num(settingsRaw.repeat, 1)), 0, 1_000_000),
      repeatDelayMs: clamp(Math.round(num(settingsRaw.repeatDelayMs, 0)), 0, 3_600_000)
    },
    ...project,
    ...body,
    stats: {
      runs: Math.max(0, Math.round(num(statsRaw.runs, 0))),
      lastRunAt: isIsoDate(statsRaw.lastRunAt) ? statsRaw.lastRunAt : null,
      lastRunStatus: statsRaw.lastRunStatus === 'success' || statsRaw.lastRunStatus === 'error' || statsRaw.lastRunStatus === 'stopped' ? statsRaw.lastRunStatus : null
    }
  };

  return { macro, warnings: dedupeWarnings(warnings) };
}

function dedupeWarnings(warnings: string[]): string[] {
  const counts = new Map<string, number>();
  for (const w of warnings) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts.entries()].map(([msg, n]) => (n > 1 ? `${msg} (×${n})` : msg));
}

/** Parses the content of a `.mmacro` file. Throws MacroFormatError with a readable message. */
export function parseMacroFile(text: string): SanitizeResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new MacroFormatError(`The file is not valid JSON (${err instanceof Error ? err.message : 'parse error'}).`);
  }
  if (!isRecord(data)) throw new MacroFormatError('The file does not contain a MonoMacro document.');
  if (data.format !== FILE_FORMAT) {
    throw new MacroFormatError(`Unsupported file format "${String(data.format ?? 'unknown')}" — expected format "monomacro".`);
  }
  const version = typeof data.version === 'number' ? data.version : 0;
  if (!Number.isInteger(version) || version < 1) throw new MacroFormatError('The file has a missing or invalid format version.');
  if (version > FILE_VERSION) {
    throw new MacroFormatError(`This file was created with format version ${version}, but this version of MonoMacro supports up to version ${FILE_VERSION}.`);
  }
  return sanitizeMacro(data.macro, version);
}

/** Gives an imported macro a fresh id (used when the id already exists locally). */
export function regenerateMacroId(macro: Macro): Macro {
  return { ...macro, id: newId('m') };
}
