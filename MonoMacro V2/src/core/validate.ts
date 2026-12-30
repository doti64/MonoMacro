/** Macro validation, run-readiness checks and duration estimation. */
import { hasAction } from './actions';
import { expressionError } from './expressions';
import { getDef, parseFlow, type FlowChain, type FlowNode } from './flow';
import { callMap, callTarget, focusScript, getScript, listScripts, reachableScripts, recursionPath, sameTask, startsTask, taskNames, variablesInScope, type ScriptRef } from './project';
import { usesTags } from './tags';
import type { ActionInstance, Macro, ScriptBody, ScriptInfo } from './types';
import { formatMs, isRecord } from './util';

export interface MacroIssue {
  level: 'error' | 'warning';
  nodeId?: string;
  message: string;
  /** Script the issue belongs to. */
  scriptId?: string;
}

/** The script a step belongs to, needed to check variables, calls and assets. */
export interface StepContext {
  macro: Macro;
  info: ScriptInfo;
}

export function validateActionInstance(action: ActionInstance, context?: StepContext): string | null {
  if (!hasAction(action.type)) return `Unknown action type "${action.type}". It may come from a newer MonoMacro version.`;
  if (!action.enabled) return null;
  const def = getDef(action.type);
  // Computed parameters are checked again with their real values when the step runs.
  const known = new Set(context ? variablesInScope(context.macro, context.info).map((v) => v.def.name) : []);
  const problem = def.validate && !action.bindings && !usesTags(def, action, known) ? def.validate(action.params) : null;
  return problem ?? (context ? contextError(action, context) : null);
}

/** Problems with the variables, calls and assets a step refers to. */
function contextError(action: ActionInstance, { macro, info }: StepContext): string | null {
  const def = getDef(action.type);
  const scope = variablesInScope(macro, info);
  const names = new Set(scope.map((v) => v.def.name));
  const isImage = (name: string): boolean => scope.find((v) => v.def.name === name)?.def.type === 'image';

  for (const [key, source] of Object.entries(action.bindings ?? {})) {
    const field = def.params.find((f) => f.key === key);
    const problem = field && expressionError(source, names);
    if (problem) return `${field.label}: ${problem}`;
  }
  for (const field of def.params) {
    if (field.showIf && !field.showIf(action.params)) continue;
    const value = action.params[field.key];
    if (field.type === 'expression') {
      const problem = expressionError(String(value ?? ''), names);
      if (problem) return `${field.label}: ${problem}`;
    } else if ((field.type === 'variable' || (field.type === 'output' && value)) && !names.has(String(value))) {
      return `Variable "${String(value)}" does not exist here.`;
    } else if (field.type === 'output' && value && isImage(String(value)) !== (field.valueType === 'image')) {
      return field.valueType === 'image' ? `Variable "${String(value)}" is not an image variable.` : `Variable "${String(value)}" is for images. Choose another one.`;
    } else if (field.type === 'images' && Array.isArray(value)) {
      const wrong = value.map(String).find((name) => !isImage(name));
      if (wrong !== undefined) return names.has(wrong) ? `Variable "${wrong}" is not an image variable.` : `Variable "${wrong}" does not exist here.`;
    } else if (field.type === 'condition' && isRecord(value) && value.type === 'expr') {
      const problem = expressionError(String(value.expression ?? ''), names);
      if (problem) return `${field.label}: ${problem}`;
    } else if (field.type === 'asset' && value && !macro.assets.some((a) => a.id === value)) {
      return 'The asset no longer exists.';
    } else if (field.type === 'task' && String(value ?? '').trim() && !taskNames(macro).some((n) => sameTask(n, String(value)))) {
      return `No step starts a task named "${String(value).trim()}".`;
    }
  }
  if (def.role !== 'call') return null;

  const target = getScript(macro, callTarget(action))?.info;
  if (!target) return callTarget(action) ? 'The called script or operation does not exist in this macro.' : 'Choose what to run.';
  const task = startsTask(action);
  // A task begins anew, so it cannot recurse.
  const path = task ? null : recursionPath(macro, info.id, target.id);
  if (path) return `Recursive call: ${path.join(' → ')}.`;
  const args = callMap(action, 'args');
  for (const input of target.inputs) {
    const problem = args[input.id] ? expressionError(args[input.id], names) : null;
    if (problem) return `Input ${input.name}: ${problem}`;
  }
  const results = callMap(action, 'results');
  for (const output of target.outputs) {
    if (results[output.id] && !names.has(results[output.id])) return `Output ${output.name}: variable "${results[output.id]}" does not exist here.`;
    // The variables of this script may be gone when the task ends.
    if (task && results[output.id] && scope.find((v) => v.def.name === results[output.id])?.scope !== 'shared') {
      return `Output ${output.name}: a task can only store its results in shared variables, and "${results[output.id]}" is a local one.`;
    }
  }
  return null;
}

/**
 * Checks the main script and everything it can call. Scripts that are never
 * called cannot stop the macro from running, so their errors are warnings.
 */
export function validateMacro(macro: Macro): MacroIssue[] {
  const used = reachableScripts(macro);
  return listScripts(macro).flatMap((script) => {
    const { info, kind } = script;
    return validateScript(macro, script).map((issue): MacroIssue => {
      if (kind === 'entry') return issue;
      const active = used.has(info.id);
      return { ...issue, level: active ? issue.level : 'warning', message: `${info.name}${active ? '' : ' (not used)'}: ${issue.message}` };
    });
  });
}

/** Checks the steps of one script. */
export function validateScript(owner: Macro, script: ScriptRef): MacroIssue[] {
  const { info } = script;
  return checkBody(focusScript(owner, info.id), { macro: owner, info }, script.kind === 'entry').map((issue) => ({ ...issue, scriptId: info.id }));
}

function checkBody(macro: ScriptBody, context: StepContext, isEntry: boolean): MacroIssue[] {
  const issues: MacroIssue[] = [];
  const ids = new Set<string>();

  if (macro.actions.length === 0) {
    issues.push(
      isEntry
        ? { level: 'error', message: 'The macro has no actions yet. Add an action from the library.' }
        : { level: 'warning', message: 'This script has no steps yet.' }
    );
    return issues;
  }

  for (const a of macro.actions) {
    if (ids.has(a.id)) issues.push({ level: 'error', nodeId: a.id, message: 'Duplicate action identifier.' });
    ids.add(a.id);
    const err = validateActionInstance(a, context);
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

function actionType(macro: ScriptBody, id: string): string {
  return macro.actions.find((a) => a.id === id)?.type ?? '';
}

export function hasBlockingIssues(issues: MacroIssue[]): boolean {
  return issues.some((i) => i.level === 'error');
}

/* -------------------------------------------------------------------------- */
/* Duration estimate                                                          */
/* -------------------------------------------------------------------------- */

/** Duration of one pass through a script. `active` holds the scripts being estimated and stops at recursive calls. */
export function estimateScriptMs(macro: Macro, body: ScriptBody, active: ReadonlySet<string> = new Set()): number {
  const byId = new Map(body.actions.map((a) => [a.id, a]));

  const chainMs = (chain: FlowChain): number => chain.reduce((sum, n) => sum + nodeMs(n), 0);

  const nodeMs = (node: FlowNode): number => {
    const action = byId.get(node.id);
    if (!action || !action.enabled) return 0;
    const def = getDef(action.type);
    if (def.role === 'call') {
      const target = getScript(macro, callTarget(action));
      // Tasks do not hold up the script that starts them.
      if (!target || startsTask(action) || active.has(target.info.id)) return 0;
      return estimateScriptMs(macro, target.body, new Set([...active, target.info.id]));
    }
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

  return chainMs(parseFlow(body).entry);
}

export function estimateDurationMs(macro: Macro): number {
  const single = estimateScriptMs(macro, macro, new Set([macro.entry.id]));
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
