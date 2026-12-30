/**
 * Flow structure helpers.
 *
 * A macro is stored as a flat list of actions plus typed connections between
 * ports. Because every output port has at most one outgoing connection and
 * every action has at most one incoming connection, the connections always
 * form a forest of structured chains (the same shape Simple mode shows as a
 * nested timeline and Advanced mode shows as nodes and edges).
 *
 * `parseFlow` converts the flat data into that forest and `compileFlow`
 * turns a modified forest back into connections + timeline order.
 */
import { getAction, registerBuiltinActions, type ActionDefinition, type PortDef } from './actions';
import type { ActionInstance, Connection, Macro } from './types';

registerBuiltinActions();

export interface FlowNode {
  id: string;
  /** Nested chains keyed by output port id (e.g. `true`, `false`, `body`). */
  children: Record<string, FlowNode[]>;
}

export type FlowChain = FlowNode[];

export interface SlotRef {
  /** null = the macro entry chain. */
  parentId: string | null;
  /** Nested output port of the parent ('' for the entry slot). */
  port: string;
}

export interface FlowForest {
  entry: FlowChain;
  unlinked: FlowChain[];
}

export const ENTRY_SLOT: SlotRef = { parentId: null, port: '' };

export function slotKey(slot: SlotRef): string {
  return slot.parentId === null ? 'entry' : `${slot.parentId}:${slot.port}`;
}

/* -------------------------------------------------------------------------- */
/* Definitions helpers                                                        */
/* -------------------------------------------------------------------------- */

const unknownCache = new Map<string, ActionDefinition>();

export function unknownActionDef(type: string): ActionDefinition {
  let def = unknownCache.get(type);
  if (!def) {
    def = {
      type,
      title: 'Unknown action',
      category: 'Unknown',
      description: `This macro uses the action type "${type}", which is not installed. Steps of this type fail when the macro runs.`,
      icon: 'unknown',
      role: 'action',
      inputs: [{ id: 'in', label: 'In' }],
      outputs: [{ id: 'out', label: 'Next', primary: true }],
      params: [],
      defaults: () => ({}),
      summary: (p) => `${type} ${JSON.stringify(p)}`.slice(0, 80),
      estimateMs: () => 0
    };
    unknownCache.set(type, def);
  }
  return def;
}

/** Definition lookup that never fails (unknown types get a safe placeholder). */
export function getDef(type: string): ActionDefinition {
  return getAction(type) ?? unknownActionDef(type);
}

export function primaryPort(def: ActionDefinition): string | null {
  if (def.outputs.length === 0) return null;
  return (def.outputs.find((o) => o.primary) ?? def.outputs[0]).id;
}

export function nestedPorts(def: ActionDefinition): PortDef[] {
  return def.outputs.filter((o) => o.nested);
}

export function portLabel(def: ActionDefinition, portId: string): string {
  return def.outputs.find((o) => o.id === portId)?.label ?? portId;
}

/* -------------------------------------------------------------------------- */
/* Parse / compile                                                            */
/* -------------------------------------------------------------------------- */

export function emptyForest(): FlowForest {
  return { entry: [], unlinked: [] };
}

/**
 * Builds the structured forest for a macro.
 * - `entry` is the chain reachable from the entry action (the root with the
 *   lowest timeline order).
 * - Every other root starts an `unlinked` chain (not executed, shown as
 *   "unlinked" in the Simple editor and as disconnected nodes in Advanced).
 */
export function parseFlow(macro: Pick<Macro, 'actions' | 'connections'>): FlowForest {
  const actions = macro.actions;
  const defs = new Map<string, ActionDefinition>();
  for (const a of actions) defs.set(a.id, getDef(a.type));

  const outgoing = new Map<string, Connection>();
  const incoming = new Map<string, Connection>();
  for (const c of macro.connections) {
    const fromDef = defs.get(c.from);
    const toDef = defs.get(c.to);
    if (!fromDef || !toDef) continue;
    if (!fromDef.outputs.some((o) => o.id === c.fromPort)) continue;
    if (incoming.has(c.to)) continue;
    const key = `${c.from}:${c.fromPort}`;
    if (!outgoing.has(key)) outgoing.set(key, c);
    incoming.set(c.to, c);
  }

  const byOrder = [...actions].sort((a, b) => a.order - b.order).map((a) => a.id);
  const visited = new Set<string>();

  const buildChain = (startId: string | null): FlowChain => {
    const chain: FlowChain = [];
    let cur = startId;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const def = defs.get(cur);
      if (!def) break;
      const node: FlowNode = { id: cur, children: {} };
      for (const port of nestedPorts(def)) {
        const edge = outgoing.get(`${cur}:${port.id}`);
        node.children[port.id] = edge && edge.to !== cur ? buildChain(edge.to) : [];
      }
      chain.push(node);
      const prim = primaryPort(def);
      const nextEdge = prim ? outgoing.get(`${cur}:${prim}`) : undefined;
      cur = nextEdge ? nextEdge.to : null;
    }
    return chain;
  };

  const roots = byOrder.filter((id) => !incoming.has(id));
  const forest: FlowForest = { entry: [], unlinked: [] };

  const entryRoot = roots[0] ?? byOrder[0] ?? null;
  if (entryRoot) forest.entry = buildChain(entryRoot);

  for (const rootId of roots) {
    if (visited.has(rootId)) continue;
    forest.unlinked.push(buildChain(rootId));
  }
  // Defensive: anything left (e.g. data with a cycle) is still shown as unlinked.
  for (const id of byOrder) {
    if (visited.has(id)) continue;
    forest.unlinked.push(buildChain(id));
  }
  return forest;
}

export interface CompiledFlow {
  actions: ActionInstance[];
  connections: Connection[];
}

/** Turns a forest back into connections and normalised timeline order. */
export function compileFlow(forest: FlowForest, actions: ActionInstance[]): CompiledFlow {
  const defs = new Map<string, ActionDefinition>();
  for (const a of actions) defs.set(a.id, getDef(a.type));

  const order = new Map<string, number>();
  const connections: Connection[] = [];
  const seen = new Set<string>();

  const visitChain = (chain: FlowChain): void => {
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i];
      if (seen.has(node.id)) continue;
      const def = defs.get(node.id);
      if (!def) continue;
      seen.add(node.id);
      order.set(node.id, order.size);

      for (const port of nestedPorts(def)) {
        const child = node.children[port.id];
        if (child && child.length > 0) {
          connections.push({ id: `${node.id}:${port.id}`, from: node.id, fromPort: port.id, to: child[0].id });
          visitChain(child);
        }
      }

      const next = chain[i + 1];
      if (next) {
        const prim = primaryPort(def);
        if (prim) connections.push({ id: `${node.id}:${prim}`, from: node.id, fromPort: prim, to: next.id });
      }
    }
  };

  visitChain(forest.entry);
  for (const chain of forest.unlinked) visitChain(chain);

  // Actions that were not part of the forest keep their relative order at the end.
  const extras = [...actions].filter((a) => !seen.has(a.id)).sort((a, b) => a.order - b.order);
  for (const a of extras) order.set(a.id, order.size);

  return {
    connections,
    actions: actions.map((a) => ({ ...a, order: order.get(a.id) ?? a.order }))
  };
}

/** Convenience: parse → compile. Produces normalised order and connection ids. */
export function normalizeFlow<T extends Pick<Macro, 'actions' | 'connections'>>(macro: T): T {
  const forest = parseFlow(macro);
  const compiled = compileFlow(forest, macro.actions);
  return { ...macro, actions: compiled.actions, connections: compiled.connections };
}

/* -------------------------------------------------------------------------- */
/* Forest queries                                                             */
/* -------------------------------------------------------------------------- */

export interface LocatedBlock {
  /** The chain array that contains the block (mutable reference into the forest). */
  chain: FlowChain;
  index: number;
  node: FlowNode;
  /** Slot of the containing chain. */
  slot: SlotRef;
}

export function locateBlock(forest: FlowForest, nodeId: string): LocatedBlock | null {
  const search = (chain: FlowChain, slot: SlotRef): LocatedBlock | null => {
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i];
      if (node.id === nodeId) return { chain, index: i, node, slot };
      for (const [port, kids] of Object.entries(node.children)) {
        const found = search(kids, { parentId: node.id, port });
        if (found) return found;
      }
    }
    return null;
  };
  return search(forest.entry, ENTRY_SLOT) ?? forest.unlinked.reduce<LocatedBlock | null>((acc, chain) => acc ?? search(chain, { parentId: null, port: '' }), null);
}

/** Returns the chain array for a slot. Optionally creates missing nested chains. */
export function getChainRef(forest: FlowForest, slot: SlotRef, create = true): FlowChain | null {
  if (slot.parentId === null) return forest.entry;
  const parent = locateBlock(forest, slot.parentId);
  if (!parent) return null;
  if (!(slot.port in parent.node.children)) {
    if (!create) return null;
    parent.node.children[slot.port] = [];
  }
  return parent.node.children[slot.port];
}

/** Collects all ids in the forest (optionally including unlinked chains). */
export function collectForestIds(forest: FlowForest): Set<string> {
  const ids = new Set<string>();
  const visit = (chain: FlowChain): void => {
    for (const node of chain) {
      if (ids.has(node.id)) continue;
      ids.add(node.id);
      for (const kids of Object.values(node.children)) visit(kids);
    }
  };
  visit(forest.entry);
  for (const chain of forest.unlinked) visit(chain);
  return ids;
}

export function collectSubtreeIds(node: FlowNode): string[] {
  const out: string[] = [];
  const visit = (n: FlowNode): void => {
    out.push(n.id);
    for (const kids of Object.values(n.children)) for (const k of kids) visit(k);
  };
  visit(node);
  return out;
}

export function isInSubtree(node: FlowNode, id: string): boolean {
  if (node.id === id) return true;
  return Object.values(node.children).some((kids) => kids.some((k) => isInSubtree(k, id)));
}

/** Applies `fn` to every node in the forest in pre-order. */
export function walkForest(forest: FlowForest, fn: (node: FlowNode, depth: number) => void): void {
  const visit = (chain: FlowChain, depth: number): void => {
    for (const node of chain) {
      fn(node, depth);
      for (const kids of Object.values(node.children)) visit(kids, depth + 1);
    }
  };
  visit(forest.entry, 0);
  for (const chain of forest.unlinked) visit(chain, 0);
}

/** Deep-clones a block, assigning new ids and recording the id mapping. */
export function cloneBlock(node: FlowNode, newActionId: () => string, map = new Map<string, string>()): FlowNode {
  const id = newActionId();
  map.set(node.id, id);
  const copy: FlowNode = { id, children: {} };
  for (const [port, kids] of Object.entries(node.children)) {
    copy.children[port] = kids.map((k) => cloneBlock(k, newActionId, map));
  }
  return copy;
}

/* -------------------------------------------------------------------------- */
/* Flat graph queries (Advanced editor)                                       */
/* -------------------------------------------------------------------------- */

export function outgoingConnection(macro: Pick<Macro, 'connections'>, from: string, port: string): Connection | undefined {
  return macro.connections.find((c) => c.from === from && c.fromPort === port);
}

export function incomingConnection(macro: Pick<Macro, 'connections'>, to: string): Connection | undefined {
  return macro.connections.find((c) => c.to === to);
}

/** True when `toId` is `fromId` or downstream of it (connecting would create a cycle). */
export function isDownstream(macro: Pick<Macro, 'connections' | 'actions'>, fromId: string, toId: string): boolean {
  if (fromId === toId) return true;
  const children = new Map<string, string[]>();
  for (const c of macro.connections) {
    const list = children.get(c.from) ?? [];
    list.push(c.to);
    children.set(c.from, list);
  }
  const stack = [fromId];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === toId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of children.get(cur) ?? []) stack.push(next);
  }
  return false;
}

/** Flat list of all nodes in timeline order (entry pre-order, then unlinked). */
export function flatOrder(forest: FlowForest): string[] {
  const ids: string[] = [];
  walkForest(forest, (n) => ids.push(n.id));
  return ids;
}
