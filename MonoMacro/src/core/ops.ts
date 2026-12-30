/**
 * Pure macro editing operations.
 *
 * Every structural edit (add, move, delete, duplicate, connect, disconnect,
 * group…) goes through the forest representation in flow.ts and is compiled
 * back into flat connections. All functions return a new Macro and never
 * mutate their input, which makes undo/redo and autosave trivial.
 */
import {
  ENTRY_SLOT,
  cloneBlock,
  collectSubtreeIds,
  compileFlow,
  getChainRef,
  isDownstream,
  isInSubtree,
  locateBlock,
  normalizeFlow,
  outgoingConnection,
  parseFlow,
  slotKey,
  type FlowChain,
  type FlowForest,
  type FlowNode,
  type SlotRef
} from './flow';
import { getDef } from './flow';
import { newId } from './ids';
import type { ActionInstance, AdvancedView, Connection, Macro, MacroGroup, Params, Vec2 } from './types';

export const GROUP_COLORS = ['#4f8cff', '#f2b34c', '#c77dff', '#2ee6a6', '#ff7a6b', '#4fd1c5', '#ff9f43', '#9aa7b8'];

export type InsertTarget =
  | { kind: 'slot'; slot: SlotRef; index: number }
  | { kind: 'before'; nodeId: string }
  | { kind: 'after'; nodeId: string };

/* -------------------------------------------------------------------------- */
/* Actions                                                                    */
/* -------------------------------------------------------------------------- */

export function createAction(type: string, overrides: Partial<ActionInstance> = {}): ActionInstance {
  const def = getDef(type);
  return {
    id: newId('a'),
    type,
    params: def.defaults(),
    enabled: true,
    order: 0,
    pos: { x: 0, y: 0 },
    groupId: null,
    ...overrides
  };
}

function pruneGroups(macro: Macro): Macro {
  const byId = new Map(macro.actions.map((a) => [a.id, a]));
  const validGroupIds = new Set(macro.groups.map((g) => g.id));
  let changed = false;
  const actions = macro.actions.map((a) => {
    if (a.groupId && (!validGroupIds.has(a.groupId) || !byId.has(a.id))) {
      changed = true;
      return { ...a, groupId: null };
    }
    return a;
  });
  const used = new Set(actions.map((a) => a.groupId).filter(Boolean));
  const groups = macro.groups.filter((g) => used.has(g.id));
  if (groups.length !== macro.groups.length) changed = true;
  return changed ? { ...macro, actions, groups } : macro;
}

function applyForest(macro: Macro, forest: FlowForest, actions: ActionInstance[] = macro.actions): Macro {
  const compiled = compileFlow(forest, actions);
  return pruneGroups({ ...macro, actions: compiled.actions, connections: compiled.connections });
}

export function resolveTarget(forest: FlowForest, target: InsertTarget): { slot: SlotRef; index: number } | null {
  if (target.kind === 'slot') {
    const chain = getChainRef(forest, target.slot, false);
    if (!chain) return null;
    return { slot: target.slot, index: Math.max(0, Math.min(chain.length, Math.round(target.index))) };
  }
  if (target.kind === 'before') {
    const loc = locateBlock(forest, target.nodeId);
    return loc ? { slot: loc.slot, index: loc.index } : null;
  }
  const loc = locateBlock(forest, target.nodeId);
  return loc ? { slot: loc.slot, index: loc.index + 1 } : null;
}

/** Inserts blocks (whose action instances are already present in `actions`). */
export function insertBlocks(macro: Macro, target: InsertTarget, blocks: FlowNode[], actions: ActionInstance[] = macro.actions): Macro {
  if (blocks.length === 0) return macro;
  const forest = parseFlow(macro);
  const resolved = resolveTarget(forest, target);
  if (!resolved) return macro;
  const chain = getChainRef(forest, resolved.slot, true);
  if (!chain) return macro;
  chain.splice(resolved.index, 0, ...blocks);
  return applyForest(macro, forest, actions);
}

/** Inserts a single brand-new action at the target. Returns the new macro and its id. */
export function insertNewAction(macro: Macro, target: InsertTarget, action: ActionInstance): { macro: Macro; id: string } {
  const next = insertBlocks(macro, target, [{ id: action.id, children: {} }], [...macro.actions, action]);
  return { macro: next, id: action.id };
}

/** Appends an action to the end of the entry chain. */
export function appendToEntry(macro: Macro, action: ActionInstance): { macro: Macro; id: string } {
  const forest = parseFlow(macro);
  const tail = forest.entry[forest.entry.length - 1];
  const target: InsertTarget = tail ? { kind: 'after', nodeId: tail.id } : { kind: 'slot', slot: ENTRY_SLOT, index: 0 };
  return insertNewAction(macro, target, action);
}

/** Adds an action as a new unlinked root (not executed until connected). */
export function addUnlinkedAction(macro: Macro, action: ActionInstance): Macro {
  const forest = parseFlow(macro);
  forest.unlinked.push([{ id: action.id, children: {} }]);
  return applyForest(macro, forest, [...macro.actions, action]);
}

/** Removes blocks (including nested children of control-flow blocks) from the forest. */
export function removeNodes(macro: Macro, nodeIds: string | string[]): Macro {
  const ids = new Set(typeof nodeIds === 'string' ? [nodeIds] : nodeIds);
  if (ids.size === 0) return macro;
  const forest = parseFlow(macro);
  const removeIds = new Set<string>();
  for (const id of ids) {
    const loc = locateBlock(forest, id);
    if (!loc) continue;
    for (const sub of collectSubtreeIds(loc.node)) removeIds.add(sub);
    loc.chain.splice(loc.index, 1);
  }
  if (removeIds.size === 0) return macro;
  const actions = macro.actions.filter((a) => !removeIds.has(a.id));
  const next = applyForest(macro, forest, actions);
  return next;
}

/** Number of actions that removing `nodeId` would delete (including nested blocks). */
export function countRemoval(macro: Pick<Macro, 'actions' | 'connections' | 'groups'>, nodeId: string): number {
  const forest = parseFlow(macro as Macro);
  const loc = locateBlock(forest, nodeId);
  return loc ? collectSubtreeIds(loc.node).length : 0;
}

/** Duplicates blocks (with their nested content and parameter values). */
export function duplicateNodes(
  macro: Macro,
  nodeIds: string[],
  target?: InsertTarget,
  offset: Vec2 = { x: 0, y: 0 }
): { macro: Macro; newIds: string[] } {
  const forest = parseFlow(macro);
  const byId = new Map(macro.actions.map((a) => [a.id, a]));
  const flat = flatIds(forest);
  const ordered = [...new Set(nodeIds)]
    .filter((id) => locateBlock(forest, id))
    .sort((a, b) => flat.indexOf(a) - flat.indexOf(b));
  if (ordered.length === 0) return { macro, newIds: [] };

  const newActions: ActionInstance[] = [];
  const blocks: FlowNode[] = [];
  const newIds: string[] = [];
  const idMap = new Map<string, string>();

  for (const id of ordered) {
    const loc = locateBlock(forest, id)!;
    const clone = cloneBlock(loc.node, () => newId('a'), idMap);
    blocks.push(clone);
    newIds.push(clone.id);
  }
  for (const [oldId, newActionId] of idMap) {
    const src = byId.get(oldId);
    if (!src) continue;
    newActions.push({
      ...src,
      id: newActionId,
      params: structuredClone(src.params),
      pos: { x: src.pos.x + offset.x, y: src.pos.y + offset.y },
      groupId: null
    });
  }

  // Default insertion point: directly after the last selected node (in forest order).
  let resolvedTarget = target;
  if (!resolvedTarget) {
    let lastIdx = -1;
    for (const id of nodeIds) {
      const i = flat.indexOf(id);
      if (i > lastIdx) lastIdx = i;
    }
    resolvedTarget = lastIdx >= 0 && flat[lastIdx] ? { kind: 'after', nodeId: flat[lastIdx] } : { kind: 'slot', slot: ENTRY_SLOT, index: 0 };
  }

  const withActions = [...macro.actions, ...newActions];
  const next = insertBlocks(macro, resolvedTarget, blocks, withActions);
  if (next === macro) return { macro, newIds: [] };
  return { macro: next, newIds };
}

function flatIds(forest: FlowForest): string[] {
  const ids: string[] = [];
  const visit = (chain: FlowChain): void => {
    for (const node of chain) {
      ids.push(node.id);
      for (const kids of Object.values(node.children)) visit(kids);
    }
  };
  visit(forest.entry);
  for (const chain of forest.unlinked) visit(chain);
  return ids;
}

/** Moves an existing block (with its nested content) to a target position. */
export function moveNode(macro: Macro, nodeId: string, target: InsertTarget): Macro {
  const forest = parseFlow(macro);
  const src = locateBlock(forest, nodeId);
  if (!src) return macro;
  const resolved = resolveTarget(forest, target);
  if (!resolved) return macro;

  // Never allow moving a block into its own subtree.
  if (resolved.slot.parentId && isInSubtree(src.node, resolved.slot.parentId)) return macro;
  if (target.kind === 'before' || target.kind === 'after') {
    if (isInSubtree(src.node, target.nodeId)) return macro;
  }
  const destChain = getChainRef(forest, resolved.slot, true);
  if (!destChain) return macro;

  let index = resolved.index;
  if (destChain === src.chain && src.index < index) index -= 1;
  src.chain.splice(src.index, 1);
  index = Math.max(0, Math.min(destChain.length, index));
  destChain.splice(index, 0, src.node);
  return applyForest(macro, forest);
}

/* -------------------------------------------------------------------------- */
/* Connections (Advanced canvas)                                              */
/* -------------------------------------------------------------------------- */

export type ConnectResult = { macro: Macro; ok: boolean; error?: string };

export function connectPorts(macro: Macro, fromId: string, fromPort: string, toId: string): ConnectResult {
  const from = macro.actions.find((a) => a.id === fromId);
  const to = macro.actions.find((a) => a.id === toId);
  if (!from || !to) return { macro, ok: false, error: 'Action not found.' };
  if (fromId === toId) return { macro, ok: false, error: 'An action cannot connect to itself.' };
  const def = getDef(from.type);
  const outPort = def.outputs.find((o) => o.id === fromPort);
  if (!outPort) return { macro, ok: false, error: 'Unknown output port.' };
  if (isDownstream(macro, toId, fromId)) {
    return { macro, ok: false, error: 'That connection would create a loop. Use a Loop block for repetition.' };
  }
  // Re-connecting the same edge is a no-op.
  if (outgoingConnection(macro, fromId, fromPort)?.to === toId) return { macro, ok: true };

  const forest = parseFlow(macro);

  // 1. Detach the target from its current position (its incoming connection is replaced).
  const toLoc = locateBlock(forest, toId);
  let block: FlowNode;
  if (toLoc) {
    block = toLoc.node;
    toLoc.chain.splice(toLoc.index, 1);
  } else {
    return { macro, ok: false, error: 'Action not found in flow.' };
  }

  // 2. Clear whatever was connected to the source port (detached target becomes unlinked).
  const srcLoc = locateBlock(forest, fromId);
  if (!srcLoc) return { macro, ok: false, error: 'Source action not found.' };
  if (outPort.nested) {
    // The whole branch chain is disconnected from the port.
    const existing = srcLoc.node.children[fromPort] ?? [];
    if (existing.length > 0) forest.unlinked.push(existing);
    srcLoc.node.children[fromPort] = [block];
  } else if (outPort.primary) {
    // The whole downstream suffix is disconnected from the port.
    const suffix = srcLoc.chain.splice(srcLoc.index + 1);
    if (suffix.length > 0) forest.unlinked.push(suffix);
    srcLoc.chain.splice(srcLoc.index + 1, 0, block);
  } else {
    return { macro, ok: false, error: 'Unsupported output port.' };
  }

  return { macro: applyForest(macro, forest), ok: true };
}

/** Removes the connection leaving an output port; the detached chain becomes unlinked. */
export function disconnectPort(macro: Macro, fromId: string, fromPort: string): Macro {
  const def = getDef(macro.actions.find((a) => a.id === fromId)?.type ?? '');
  const port = def.outputs.find((o) => o.id === fromPort);
  if (!port) return macro;
  const forest = parseFlow(macro);
  const src = locateBlock(forest, fromId);
  if (!src) return macro;
  if (port.nested) {
    const kids = src.node.children[fromPort] ?? [];
    if (kids.length === 0) return macro;
    src.node.children[fromPort] = [];
    forest.unlinked.push(kids);
  } else if (port.primary) {
    if (src.chain.length <= src.index + 1) return macro;
    const suffix = src.chain.splice(src.index + 1);
    forest.unlinked.push(suffix);
  }
  return applyForest(macro, forest);
}

export function disconnectConnection(macro: Macro, connectionId: string): Macro {
  const conn = macro.connections.find((c) => c.id === connectionId);
  if (!conn) return macro;
  return disconnectPort(macro, conn.from, conn.fromPort);
}

export function canConnect(macro: Pick<Macro, 'actions' | 'connections'>, fromId: string, fromPort: string, toId: string): string | null {
  const from = macro.actions.find((a) => a.id === fromId);
  if (!from) return 'Action not found.';
  if (fromId === toId) return 'An action cannot connect to itself.';
  const def = getDef(from.type);
  if (!def.outputs.some((o) => o.id === fromPort)) return 'Unknown output port.';
  if (isDownstream(macro, toId, fromId)) return 'That connection would create a loop.';
  return null;
}

/* -------------------------------------------------------------------------- */
/* Property updates                                                           */
/* -------------------------------------------------------------------------- */

export function updateAction(macro: Macro, id: string, patch: Partial<ActionInstance>): Macro {
  let changed = false;
  const actions = macro.actions.map((a) => {
    if (a.id !== id) return a;
    changed = true;
    return { ...a, ...patch };
  });
  return changed ? { ...macro, actions } : macro;
}

export function setActionParam(macro: Macro, id: string, key: string, value: unknown): Macro {
  let changed = false;
  const actions = macro.actions.map((a) => {
    if (a.id !== id) return a;
    if (a.params[key] === value) return a;
    changed = true;
    return { ...a, params: { ...a.params, [key]: value } };
  });
  return changed ? { ...macro, actions } : macro;
}

export function setActionParamObject(macro: Macro, id: string, key: string, value: Params): Macro {
  return setActionParam(macro, id, key, value);
}

export function setActionPositions(macro: Macro, positions: Record<string, Vec2>): Macro {
  let changed = false;
  const actions = macro.actions.map((a) => {
    const p = positions[a.id];
    if (!p) return a;
    if (a.pos.x === p.x && a.pos.y === p.y) return a;
    changed = true;
    return { ...a, pos: { x: p.x, y: p.y } };
  });
  return changed ? { ...macro, actions } : macro;
}

export function setView(macro: Macro, patch: Partial<AdvancedView>): Macro {
  return { ...macro, view: { ...macro.view, advanced: { ...macro.view.advanced, ...patch } } };
}

/* -------------------------------------------------------------------------- */
/* Groups                                                                     */
/* -------------------------------------------------------------------------- */

function nextGroupTitle(groups: MacroGroup[]): string {
  const existing = new Set(groups.map((g) => g.title.toLowerCase()));
  let n = groups.length + 1;
  while (existing.has(`group ${n}`)) n += 1;
  return `Group ${n}`;
}

export function groupActions(macro: Macro, actionIds: string[], opts: { title?: string; color?: string } = {}): { macro: Macro; groupId: string } {
  const ids = new Set(actionIds.filter((id) => macro.actions.some((a) => a.id === id)));
  if (ids.size === 0) return { macro, groupId: '' };
  const groupsOfSelection = new Set(macro.actions.filter((a) => ids.has(a.id) && a.groupId).map((a) => a.groupId as string));
  if (groupsOfSelection.size === 1) {
    const only = [...groupsOfSelection][0];
    const allInSame = macro.actions.every((a) => !ids.has(a.id) || a.groupId === only);
    if (allInSame) return { macro, groupId: only };
  }
  const groupId = newId('g');
  const usedColors = new Set(macro.groups.map((g) => g.color));
  const color = opts.color ?? GROUP_COLORS.find((c) => !usedColors.has(c)) ?? GROUP_COLORS[macro.groups.length % GROUP_COLORS.length];
  const group: MacroGroup = { id: groupId, title: opts.title ?? nextGroupTitle(macro.groups), color };
  const actions = macro.actions.map((a) => (ids.has(a.id) ? { ...a, groupId } : a));
  const groups = [...macro.groups, group];
  return { macro: pruneGroups({ ...macro, actions, groups }), groupId };
}

export function ungroup(macro: Macro, groupId: string): Macro {
  if (!macro.groups.some((g) => g.id === groupId)) return macro;
  const actions = macro.actions.map((a) => (a.groupId === groupId ? { ...a, groupId: null } : a));
  return { ...macro, actions, groups: macro.groups.filter((g) => g.id !== groupId) };
}

export function updateGroup(macro: Macro, groupId: string, patch: Partial<Pick<MacroGroup, 'title' | 'color' | 'collapsedSimple' | 'collapsedAdvanced'>>): Macro {
  let changed = false;
  const groups = macro.groups.map((g) => {
    if (g.id !== groupId) return g;
    changed = true;
    return { ...g, ...patch };
  });
  return changed ? { ...macro, groups } : macro;
}

export function groupMembers(macro: Pick<Macro, 'actions'>, groupId: string): ActionInstance[] {
  return macro.actions.filter((a) => a.groupId === groupId);
}

/* -------------------------------------------------------------------------- */
/* Macro-level normalisation                                                  */
/* -------------------------------------------------------------------------- */

export function normalizeMacro(macro: Macro): Macro {
  return pruneGroups(normalizeFlow(macro));
}

export { outgoingConnection, slotKey };
export type { FlowForest, FlowNode, SlotRef };

/* -------------------------------------------------------------------------- */
/* Clipboard & reordering                                                     */
/* -------------------------------------------------------------------------- */

/** Self-contained copy of steps (with nested content) that can be pasted into any macro. */
export interface StepClip {
  blocks: FlowNode[];
  actions: ActionInstance[];
}

/** Copies steps in timeline order. Steps nested inside another copied step come along with it. */
export function copyBlocks(macro: Macro, nodeIds: string[]): StepClip {
  const forest = parseFlow(macro);
  const wanted = new Set(nodeIds);
  const covered = new Set<string>();
  const blocks: FlowNode[] = [];
  for (const id of flatIds(forest)) {
    if (!wanted.has(id) || covered.has(id)) continue;
    const loc = locateBlock(forest, id);
    if (!loc) continue;
    blocks.push(structuredClone(loc.node));
    for (const sub of collectSubtreeIds(loc.node)) covered.add(sub);
  }
  return { blocks, actions: structuredClone(macro.actions.filter((a) => covered.has(a.id))) };
}

/** Pastes copied steps with fresh ids. */
export function pasteBlocks(macro: Macro, clip: StepClip, target: InsertTarget, offset: Vec2 = { x: 0, y: 0 }): { macro: Macro; newIds: string[]; allIds: string[] } {
  const idMap = new Map<string, string>();
  const blocks = clip.blocks.map((b) => cloneBlock(b, () => newId('a'), idMap));
  const actions = clip.actions.map((a) => ({
    ...structuredClone(a),
    id: idMap.get(a.id) ?? newId('a'),
    pos: { x: a.pos.x + offset.x, y: a.pos.y + offset.y },
    groupId: null
  }));
  const next = insertBlocks(macro, target, blocks, [...macro.actions, ...actions]);
  if (next === macro) return { macro, newIds: [], allIds: [] };
  return { macro: next, newIds: blocks.map((b) => b.id), allIds: [...idMap.values()] };
}

/** Moves a step up (-1) or down (+1) within its own chain. */
export function shiftNode(macro: Macro, nodeId: string, delta: -1 | 1): Macro {
  const forest = parseFlow(macro);
  const loc = locateBlock(forest, nodeId);
  const neighbour = loc?.chain[loc.index + delta];
  if (!loc || !neighbour) return macro;
  loc.chain[loc.index + delta] = loc.node;
  loc.chain[loc.index] = neighbour;
  return applyForest(macro, forest);
}
