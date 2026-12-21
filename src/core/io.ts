/**
 * MonoMacro file format (`.mmacro`) — serialisation, validation and migration.
 * See docs/FILE_FORMAT.md for the documented format.
 */
import { registerBuiltinActions, getAction } from './actions';
import { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON, isValidMacroIcon } from './icons';
import { newId, nowIso } from './ids';
import { normalizeFlow, getDef } from './flow';
import {
  FILE_FORMAT,
  FILE_VERSION,
  type ActionInstance,
  type Connection,
  type Macro,
  type MacroFileEnvelope,
  type MacroGroup,
  type Params
} from './types';
import { clamp, normalizeTag, toStr } from './util';
import { normalizeHexColor } from './conditions';

registerBuiltinActions();

export class MacroFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MacroFormatError';
  }
}

export function serializeMacroFile(macro: Macro, exportedAt: string = nowIso()): string {
  const envelope: MacroFileEnvelope = {
    format: FILE_FORMAT,
    version: FILE_VERSION,
    app: 'MonoMacro 1.0.0',
    exportedAt,
    macro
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export interface SanitizeResult {
  macro: Macro;
  warnings: string[];
}

/** Validates and normalises an untrusted macro object. Throws MacroFormatError when unusable. */
export function sanitizeMacro(raw: unknown): SanitizeResult {
  const warnings: string[] = [];
  if (!isRecord(raw)) throw new MacroFormatError('The macro data is not an object.');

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
  const viewRaw = isRecord(raw.view) && isRecord(raw.view.advanced) ? raw.view.advanced : {};
  const statsRaw = isRecord(raw.stats) ? raw.stats : {};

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
  if (!Array.isArray(raw.actions)) throw new MacroFormatError('The macro has no "actions" list.');
  const actions: ActionInstance[] = [];
  const seenActions = new Set<string>();
  const groupIds = new Set(groups.map((g) => g.id));
  let unknownTypes = 0;
  let fixedIds = 0;

  (raw.actions as unknown[]).forEach((entry, index) => {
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
      aid = newId('a');
      fixedIds += 1;
    }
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
    const from = toStr(c.from, '');
    const fromPort = toStr(c.fromPort, '');
    const to = toStr(c.to, '');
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

  const macroBase: Macro = {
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
    actions,
    connections: [],
    groups,
    view: {
      advanced: {
        panX: num(viewRaw.panX, 48),
        panY: num(viewRaw.panY, 48),
        zoom: clamp(num(viewRaw.zoom, 1), 0.25, 3)
      }
    },
    stats: {
      runs: Math.max(0, Math.round(num(statsRaw.runs, 0))),
      lastRunAt: isIsoDate(statsRaw.lastRunAt) ? statsRaw.lastRunAt : null,
      lastRunStatus: statsRaw.lastRunStatus === 'success' || statsRaw.lastRunStatus === 'error' || statsRaw.lastRunStatus === 'stopped' ? statsRaw.lastRunStatus : null
    }
  };

  // Let the flow normaliser produce the canonical structure. It also drops
  // connections that would create cycles or duplicate ports.
  const normalized = normalizeFlow({ ...macroBase, connections: keptConnections });

  // Drop group references to groups that ended up empty.
  const usedGroups = new Set(normalized.actions.map((a) => a.groupId).filter(Boolean));
  normalized.groups = normalized.groups.filter((g) => usedGroups.has(g.id));

  return { macro: normalized, warnings: dedupeWarnings(warnings) };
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
  return sanitizeMacro(data.macro);
}

/** Gives an imported macro a fresh id (used when the id already exists locally). */
export function regenerateMacroId(macro: Macro): Macro {
  return { ...macro, id: newId('m') };
}
