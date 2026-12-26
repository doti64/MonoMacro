/**
 * Macro execution engine (pure TypeScript).
 *
 * The engine walks the structured flow of a macro (entry chain, branches,
 * loops) and drives an abstract host for input, screen access, timing and
 * logging. The main process supplies a real Windows host or a simulated
 * (dry-run) host; tests supply a deterministic virtual host.
 */
import { registerBuiltinActions } from '../actions';
import { normalizeCondition, parseHexColor, type Condition } from '../conditions';
import { getDef, outgoingConnection, primaryPort } from '../flow';
import type { ActionContext, ActionDefinition, ActionInstance, EngineHost, Macro } from '../types';
import { clamp, createAbortError, isAbortError, toNumber, toStr } from '../util';
import type { LoopFrame, MacroDebugger } from './debugger';

registerBuiltinActions();

export interface EngineOptions {
  /** Hard safety limit on executed steps (protects against accidental endless loops). */
  maxSteps?: number;
  /** Pauses the run at breakpoints and while stepping. */
  debug?: MacroDebugger;
}

export interface RunResult {
  status: 'success' | 'error' | 'stopped';
  error?: string;
  failedNodeId?: string;
  durationMs: number;
  steps: number;
  repeats: number;
}

type FlowSignal = 'normal' | 'break' | 'continue' | 'stop';

class EngineError extends Error {
  constructor(
    message: string,
    public readonly nodeId: string | null
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

function hex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
}

export class MacroEngine {
  private readonly byId: Map<string, ActionInstance>;
  private readonly maxSteps: number;
  private readonly debug: MacroDebugger | null;
  private steps = 0;
  private repeatIndex = 0;
  /** Loops currently being executed, outermost first. */
  private readonly loops: LoopFrame[] = [];

  constructor(
    private readonly macro: Macro,
    private readonly host: EngineHost,
    options: EngineOptions = {}
  ) {
    this.byId = new Map(macro.actions.map((a) => [a.id, a]));
    this.maxSteps = options.maxSteps ?? 2_000_000;
    this.debug = options.debug ?? null;
  }

  private get stopped(): boolean {
    return this.host.signal.aborted;
  }

  private checkAbort(): void {
    if (this.stopped) throw createAbortError();
  }

  private async sleep(ms: number): Promise<void> {
    this.checkAbort();
    if (ms <= 0) return;
    await this.host.sleep(ms, this.host.signal);
    this.checkAbort();
  }

  private emitNode(nodeId: string, phase: 'enter' | 'exit'): void {
    this.host.emit({ type: 'node', nodeId, phase });
  }

  async run(): Promise<RunResult> {
    const startedAt = this.host.now();
    let status: RunResult['status'] = 'success';
    let error: string | undefined;
    let failedNodeId: string | undefined;
    let repeats = 0;
    const repeat = Math.max(0, Math.round(toNumber(this.macro.settings.repeat, 1)));
    const repeatDelay = Math.max(0, toNumber(this.macro.settings.repeatDelayMs, 0));

    try {
      const entry = this.findEntryId();
      if (!entry) throw new EngineError('The macro has no actions to run.', null);

      if (repeat === 0) {
        for (;;) {
          this.checkAbort();
          repeats += 1;
          this.repeatIndex = repeats;
          const sig = await this.runChain(entry, 0);
          if (sig === 'stop') break;
          if (repeatDelay > 0) await this.sleep(repeatDelay);
        }
      } else {
        for (let r = 1; r <= repeat; r++) {
          this.checkAbort();
          repeats += 1;
          this.repeatIndex = repeats;
          const sig = await this.runChain(entry, 0);
          if (sig === 'stop') break;
          if (r < repeat && repeatDelay > 0) await this.sleep(repeatDelay);
        }
      }
    } catch (err) {
      if (isAbortError(err) || this.stopped) {
        status = 'stopped';
      } else {
        status = 'error';
        error = err instanceof Error ? err.message : String(err);
        failedNodeId = err instanceof EngineError ? (err.nodeId ?? undefined) : undefined;
      }
    }

    return {
      status,
      error,
      failedNodeId,
      durationMs: Math.max(0, this.host.now() - startedAt),
      steps: this.steps,
      repeats
    };
  }

  private findEntryId(): string | null {
    if (this.macro.actions.length === 0) return null;
    const incoming = new Set(this.macro.connections.map((c) => c.to));
    const roots = this.macro.actions.filter((a) => !incoming.has(a.id)).sort((a, b) => a.order - b.order);
    return roots[0]?.id ?? this.macro.actions[0].id;
  }

  private async runChain(startId: string | null, depth: number): Promise<FlowSignal> {
    if (depth > 256) throw new EngineError('Blocks are nested too deeply (more than 256 levels).', null);
    let current = startId;

    while (current) {
      this.checkAbort();
      const action = this.byId.get(current);
      if (!action) return 'normal';
      const def = getDef(action.type);
      const primary = primaryPort(def);
      const nextId = primary ? (outgoingConnection(this.macro, action.id, primary)?.to ?? null) : null;

      if (!action.enabled) {
        current = nextId;
        continue;
      }

      if (this.debug) {
        await this.debug.beforeStep(
          { nodeId: action.id, depth, step: this.steps + 1, repeat: this.repeatIndex, loops: this.loops.map((l) => ({ ...l })) },
          this.host.signal
        );
        this.checkAbort();
      }

      this.steps += 1;
      if (this.steps > this.maxSteps) {
        throw new EngineError(`Step limit exceeded (${this.maxSteps.toLocaleString('en-US')} steps). The macro may be stuck in an endless loop.`, action.id);
      }

      switch (def.role) {
        case 'action': {
          await this.execAction(action, def);
          current = nextId;
          break;
        }
        case 'stop': {
          this.emitNode(action.id, 'enter');
          this.host.emit({ type: 'log', level: 'info', message: 'End macro requested.', nodeId: action.id });
          this.emitNode(action.id, 'exit');
          return 'stop';
        }
        case 'break':
        case 'continue': {
          this.emitNode(action.id, 'enter');
          this.emitNode(action.id, 'exit');
          return def.role;
        }
        case 'if': {
          this.emitNode(action.id, 'enter');
          try {
            const res = await this.evalCondition(action.params.condition as Condition | undefined, action.id);
            this.host.emit({ type: 'log', level: 'info', message: `If → ${res.value ? 'Then' : 'Else'} (${res.detail})`, nodeId: action.id });
            const branchStart = outgoingConnection(this.macro, action.id, res.value ? 'true' : 'false')?.to ?? null;
            const signal: FlowSignal = branchStart ? await this.runChain(branchStart, depth + 1) : 'normal';
            if (signal !== 'normal') return signal;
          } finally {
            this.emitNode(action.id, 'exit');
          }
          current = nextId;
          break;
        }
        case 'loop': {
          this.emitNode(action.id, 'enter');
          let signal: FlowSignal = 'normal';
          const frame: LoopFrame = { nodeId: action.id, iteration: 0, total: null };
          this.loops.push(frame);
          try {
            signal = await this.execLoop(action, depth, frame);
          } finally {
            this.loops.pop();
            this.emitNode(action.id, 'exit');
          }
          if (signal === 'stop') return 'stop';
          current = nextId;
          break;
        }
        default: {
          await this.execAction(action, def);
          current = nextId;
        }
      }
    }
    return 'normal';
  }

  private async execLoop(action: ActionInstance, depth: number, frame: LoopFrame): Promise<'normal' | 'stop'> {
    const p = action.params;
    const mode = toStr(p.mode, 'count');
    const interval = clamp(Math.round(toNumber(p.intervalMs, 0)), 0, 600_000);
    const bodyStart = outgoingConnection(this.macro, action.id, 'body')?.to ?? null;
    const log = (level: 'info' | 'warn', message: string): void => {
      this.host.emit({ type: 'log', level, message, nodeId: action.id });
    };

    if (!bodyStart) {
      log('warn', 'Loop body is empty — nothing to repeat.');
      return 'normal';
    }

    if (mode === 'count') {
      const count = clamp(Math.round(toNumber(p.count, 0)), 0, 1_000_000);
      frame.total = count;
      for (let i = 1; i <= count; i++) {
        this.checkAbort();
        frame.iteration = i;
        const sig = await this.runChain(bodyStart, depth + 1);
        if (sig === 'stop') return 'stop';
        if (sig === 'break') break;
        if (i < count && interval > 0) await this.sleep(interval);
      }
      return 'normal';
    }

    if (mode === 'while') {
      const maxIter = clamp(Math.round(toNumber(p.maxIterations, 100_000)), 1, 10_000_000);
      let iterations = 0;
      for (;;) {
        this.checkAbort();
        const cond = await this.evalCondition(p.condition as Condition | undefined, action.id);
        if (!cond.value) {
          log('info', `Loop finished after ${iterations} iteration${iterations === 1 ? '' : 's'} (${cond.detail})`);
          break;
        }
        iterations += 1;
        if (iterations > maxIter) {
          throw new EngineError(`Loop safety limit reached (${maxIter.toLocaleString('en-US')} iterations) at ${cond.detail}.`, action.id);
        }
        frame.iteration = iterations;
        const sig = await this.runChain(bodyStart, depth + 1);
        if (sig === 'stop') return 'stop';
        if (sig === 'break') break;
        if (interval > 0) await this.sleep(interval);
      }
      return 'normal';
    }

    // Infinite loop: runs until "Exit loop", "End macro", the step limit or the user stops it.
    for (;;) {
      this.checkAbort();
      frame.iteration += 1;
      const sig = await this.runChain(bodyStart, depth + 1);
      if (sig === 'stop') return 'stop';
      if (sig === 'break') break;
      if (interval > 0) await this.sleep(interval);
    }
    return 'normal';
  }

  private async execAction(action: ActionInstance, def: ActionDefinition): Promise<void> {
    this.emitNode(action.id, 'enter');
    try {
      if (typeof def.execute !== 'function') {
        throw new EngineError(`Action type "${action.type}" is not installed in this version of MonoMacro.`, action.id);
      }
      this.host.emit({ type: 'log', level: 'action', message: `${def.summary(action.params)}`, nodeId: action.id });
      const ctx: ActionContext = {
        input: this.host.input,
        screen: this.host.screen,
        system: this.host.system,
        sleep: (ms) => this.sleep(ms),
        log: (level, message) => this.host.emit({ type: 'log', level, message, nodeId: action.id }),
        rng: () => this.host.rng(),
        dryRun: this.host.input.name === 'simulated',
        instance: action,
        params: action.params
      };
      await def.execute(ctx, action.params, action);
    } catch (err) {
      if (isAbortError(err) || this.stopped) throw err;
      if (err instanceof EngineError) throw err;
      throw new EngineError(`${def.title}: ${err instanceof Error ? err.message : String(err)}`, action.id);
    } finally {
      this.emitNode(action.id, 'exit');
    }
  }

  private async evalCondition(input: Condition | undefined, nodeId: string | null): Promise<{ value: boolean; detail: string }> {
    const c = normalizeCondition(input);
    if (c.type === 'chance') {
      const roll = this.host.rng() * 100;
      const chance = c.chance ?? 0;
      return { value: roll < chance, detail: `random ${roll.toFixed(1)}% vs ${chance}%` };
    }
    const x = c.x ?? 0;
    const y = c.y ?? 0;
    const want = parseHexColor(c.color ?? '#ffffff') ?? { r: 255, g: 255, b: 255 };
    let px: { r: number; g: number; b: number };
    try {
      px = await this.host.screen.getPixel(x, y);
    } catch (err) {
      if (isAbortError(err) || this.stopped) throw err;
      throw new EngineError(`Could not read pixel (${x}, ${y}): ${err instanceof Error ? err.message : String(err)}`, nodeId);
    }
    const tol = Math.round(((c.tolerance ?? 0) / 100) * 255);
    const ok = Math.abs(px.r - want.r) <= tol && Math.abs(px.g - want.g) <= tol && Math.abs(px.b - want.b) <= tol;
    const actual = `#${hex2(px.r)}${hex2(px.g)}${hex2(px.b)}`;
    return {
      value: ok,
      detail: `pixel (${x}, ${y}) is ${actual}, wanted ${(c.color ?? '#ffffff').toUpperCase()} ±${c.tolerance}% → ${ok ? 'match' : 'no match'}`
    };
  }
}

/** Convenience wrapper. */
export function runMacro(macro: Macro, host: EngineHost, options?: EngineOptions): Promise<RunResult> {
  return new MacroEngine(macro, host, options).run();
}
