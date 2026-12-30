/**
 * Node geometry + auto layout, shared by the Advanced canvas renderer and the
 * engine-independent layout helpers. All coordinates are in world units.
 */
import { getDef, parseFlow, type FlowChain, type FlowNode } from './flow';
import type { ActionInstance, Macro, Vec2 } from './types';

export const NODE_WIDTH = 236;
export const NODE_HEADER_H = 30;
export const NODE_SUMMARY_H = 26;
export const NODE_OUT_ROW_H = 24;
export const NODE_OUT_ROW_H_COLLAPSED = 22;

export interface NodeOutputGeometry {
  portId: string;
  x: number;
  y: number;
}

export interface NodeGeometry {
  width: number;
  height: number;
  input: Vec2;
  outputs: NodeOutputGeometry[];
}

/** Deterministic geometry of a node (kept in sync with the CSS in nodes.css). */
export function nodeGeometry(action: Pick<ActionInstance, 'type' | 'collapsed'>): NodeGeometry {
  const def = getDef(action.type);
  const collapsed = !!action.collapsed;
  const rowH = collapsed ? NODE_OUT_ROW_H_COLLAPSED : NODE_OUT_ROW_H;
  const summaryH = collapsed ? 0 : NODE_SUMMARY_H;
  const outputs = def.outputs.map((port, i) => ({
    portId: port.id,
    x: NODE_WIDTH,
    y: NODE_HEADER_H + summaryH + i * rowH + rowH / 2
  }));
  const height = NODE_HEADER_H + summaryH + outputs.length * rowH + (outputs.length > 0 ? 6 : 4);
  return { width: NODE_WIDTH, height, input: { x: 0, y: 15 }, outputs };
}

export function outputPosition(action: ActionInstance, portId: string): Vec2 | null {
  const geo = nodeGeometry(action);
  const out = geo.outputs.find((o) => o.portId === portId);
  return out ? { x: action.pos.x + out.x, y: action.pos.y + out.y } : null;
}

export function inputPosition(action: ActionInstance): Vec2 {
  return { x: action.pos.x, y: action.pos.y + 15 };
}

export function nodeBounds(action: ActionInstance): { x: number; y: number; width: number; height: number } {
  const geo = nodeGeometry(action);
  return { x: action.pos.x, y: action.pos.y, width: geo.width, height: geo.height };
}

export function snap(value: number, grid: number): number {
  if (grid <= 0) return Math.round(value);
  return Math.round(value / grid) * grid;
}

export function snapPos(pos: Vec2, grid: number): Vec2 {
  return { x: snap(pos.x, grid), y: snap(pos.y, grid) };
}

export const AUTO_LAYOUT_GAP_Y = 36;
export const AUTO_LAYOUT_GAP_X = 72;
export const AUTO_LAYOUT_ORIGIN: Vec2 = { x: 80, y: 80 };

/**
 * Pre-order layout: the continuation chain flows downwards; nested branches
 * (Then / Else / Body) are placed to the right, below their parent block.
 */
export function computeAutoLayout(macro: Macro, origin: Vec2 = AUTO_LAYOUT_ORIGIN): Record<string, Vec2> {
  const forest = parseFlow(macro);
  const byId = new Map(macro.actions.map((a) => [a.id, a]));
  const positions: Record<string, Vec2> = {};
  let cursorY = origin.y;

  const placeChain = (chain: FlowChain, x: number): void => {
    for (const node of chain) {
      const action = byId.get(node.id);
      if (!action) continue;
      const geo = nodeGeometry(action);
      positions[node.id] = { x, y: cursorY };
      cursorY += geo.height + AUTO_LAYOUT_GAP_Y;
      const def = getDef(action.type);
      for (const port of def.outputs) {
        if (!port.nested) continue;
        placeChain(node.children[port.id] ?? [], x + NODE_WIDTH + AUTO_LAYOUT_GAP_X);
      }
    }
  };

  placeChain(forest.entry, origin.x);
  for (const chain of forest.unlinked) {
    cursorY += 24;
    placeChain(chain, origin.x);
  }
  return positions;
}

/** Bounding box of a set of nodes. */
export function boundingBox(actions: ActionInstance[]): { x: number; y: number; width: number; height: number } | null {
  if (actions.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const a of actions) {
    const b = nodeBounds(a);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function chainHasNodes(node: FlowNode, id: string): boolean {
  return node.id === id || Object.values(node.children).some((kids) => kids.some((k) => chainHasNodes(k, id)));
}
