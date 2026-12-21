/** Macro validation, run-readiness checks and duration estimation. */
import { hasAction } from './actions';
import { getDef, parseFlow, type FlowChain, type FlowNode } from './flow';
import type { ActionInstance, Macro } from './types';
import { formatMs } from './util';

export interface MacroIssue {
  level: 'error' | 'warning';
  nodeId?: string;
  message: string;
}

export function validateActionInstance(action: ActionInstance): string | null {
  if (!hasAction(action.type)) return `Unknown action type "${action.type}". It may come from a newer MonoMacro version.`;
  if (!action.enabled) return null;
  const def = getDef(action.type);
  return def.validate ? def.validate(action.params) : null;
}

export function validateMacro(macro: Macro): MacroIssue[] {
  const issues: MacroIssue[] = [];
  const ids = new Set<string>();

  if (macro.actions.length === 0) {
    issues.push({ level: 'error', message: 'The macro has no actions yet. Add an action from the library.' });
    return issues;
  }

  for (const a of macro.actions) {
    if (ids.has(a.id)) issues.push({ level: 'error', nodeId: a.id, message: 'Duplicate action identifier.' });
    ids.add(a.id);
    const err = validateActionInstance(a);
    if (err) issues.push({ level: 'error', nodeId: a.id, message: `${getDef(a.type).title}: ${err}` });
  }

  // Referential integrity of connections.
  let badConnections = 0;
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const c of macro.connections) {
    const from = macro.actions.find((a) => a.id === c.from);
    const to = macro.actions.find((a) => a.id === c.to);
    const ok = !!from && !!to && getDef(from.type).outputs.some((o) => o.id === c.fromPort);
    if (!ok) {
      badConnections += 1;
      continue;
    }
    incoming.set(c.to, (incoming.get(c.to) ?? 0) + 1);
    outgoing.set(`${c.from}:${c.fromPort}`, (outgoing.get(`${c.from}:${c.fromPort}`) ?? 0) + 1);
  }
  if (badConnections > 0) issues.push({ level: 'error', message: `${badConnections} connection(s) reference missing actions or ports.` });
  let duplicates = 0;
  for (const n of incoming.values()) if (n > 1) duplicates += n - 1;
  for (const n of outgoing.values()) if (n > 1) duplicates += n - 1;
  if (duplicates > 0) issues.push({ level: 'error', message: `${duplicates} conflicting connection(s) — each port can connect to one action only.` });

  const forest = parseFlow(macro);

  for (const chain of forest.unlinked) {
    if (chain.length > 0) {
      issues.push({
        level: 'warning',
        nodeId: chain[0].id,
        message: `An unlinked chain starting at "${getDef(actionType(macro, chain[0].id)).title}" is not connected to the entry step and will not run.`
      });
    }
  }

  const seen = new Set<string>();
  const visit = (chain: FlowChain, loopDepth: number): void => {
    for (const node of chain) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      const action = macro.actions.find((a) => a.id === node.id);
      if (!action) continue;
      const def = getDef(action.type);
      const nested = def.outputs.filter((o) => o.nested);

      if (def.role === 'loop') {
        const body = node.children['body'] ?? [];
        if (body.length === 0) {
          issues.push({ level: 'warning', nodeId: node.id, message: 'This loop has an empty body, so each iteration does nothing.' });
        }
        visit(body, loopDepth + 1);
      } else if (def.role === 'if') {
        const thenChain = node.children['true'] ?? [];
        const elseChain = node.children['false'] ?? [];
        if (thenChain.length === 0 && elseChain.length === 0) {
          issues.push({ level: 'warning', nodeId: node.id, message: 'This If block has no steps in its Then or Else branch.' });
        }
        visit(thenChain, loopDepth);
        visit(elseChain, loopDepth);
      } else if (nested.length > 0) {
        for (const port of nested) visit(node.children[port.id] ?? [], loopDepth);
      }

      if ((def.role === 'break' || def.role === 'continue') && loopDepth === 0 && action.enabled) {
        issues.push({ level: 'warning', nodeId: node.id, message: `"${def.title}" is not inside a loop and will be ignored.` });
      }
    }
  };
  visit(forest.entry, 0);
  return issues;
}

function actionType(macro: Macro, id: string): string {
  return macro.actions.find((a) => a.id === id)?.type ?? '';
}

export function hasBlockingIssues(issues: MacroIssue[]): boolean {
  return issues.some((i) => i.level === 'error');
}

/* -------------------------------------------------------------------------- */
/* Duration estimate                                                          */
/* -------------------------------------------------------------------------- */

export function estimateDurationMs(macro: Macro): number {
  const byId = new Map(macro.actions.map((a) => [a.id, a]));
  const forest = parseFlow(macro);

  const chainMs = (chain: FlowChain): number => chain.reduce((sum, n) => sum + nodeMs(n), 0);

  const nodeMs = (node: FlowNode): number => {
    const action = byId.get(node.id);
    if (!action || !action.enabled) return 0;
    const def = getDef(action.type);
    if (def.role === 'if') {
      return Math.max(chainMs(node.children['true'] ?? []), chainMs(node.children['false'] ?? []));
    }
    if (def.role === 'loop') {
      const p = action.params;
      const body = chainMs(node.children['body'] ?? []);
      const interval = typeof p.intervalMs === 'number' ? Math.max(0, p.intervalMs) : 0;
      if (p.mode === 'while') return body; // at least one pass is a reasonable lower bound
      if (p.mode === 'infinite') return body;
      const count = Math.max(0, Math.round(Number(p.count) || 0));
      if (count === 0) return 0;
      return count * body + Math.max(0, count - 1) * interval;
    }
    return def.estimateMs ? Math.max(0, def.estimateMs(action.params)) : 0;
  };

  const single = chainMs(forest.entry);
  const repeat = Math.max(0, Math.round(macro.settings.repeat));
  const repeatDelay = Math.max(0, macro.settings.repeatDelayMs);
  if (repeat === 0) return single; // infinite — one pass
  if (single === 0) return 0;
  return repeat * single + Math.max(0, repeat - 1) * repeatDelay;
}

export function estimateLabel(macro: Macro): string {
  const ms = estimateDurationMs(macro);
  const repeat = Math.round(macro.settings.repeat);
  if (ms === 0) return '0ms';
  if (repeat === 0) return `~${formatMs(ms)} / pass`;
  return `~${formatMs(ms)}`;
}
