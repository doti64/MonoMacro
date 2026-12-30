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
import { evaluateExpression, literalExpression, toNumeric, truthy } from '../expressions';
import { getDef, outgoingConnection, primaryPort } from '../flow';
import { callMap, callTarget, listScripts, type ScriptRef } from '../project';
import type { ActionContext, ActionDefinition, ActionInstance, EngineHost, Macro, ParamField, Params, Value, ValueType, VariableDef } from '../types';
import { clamp, createAbortError, isAbortError, toNumber, toStr, truncate } from '../util';
import type { LoopFrame, MacroDebugger, VariableSnapshot } from './debugger';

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

type FlowSignal = 'normal' | 'break' | 'continue' | 'return' | 'stop';

interface Slot {
  type: ValueType;
  value: Value;
}

type Variables = Map<string, Slot>;

/** One script being executed, with its own set of local variables. */
interface Frame {
  script: ScriptRef;
  byId: Map<string, ActionInstance>;
  locals: Variables;
}

/** Steps and loop iterations between two chances for the host to process events. */
const YIELD_EVERY = 200;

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

function convert(value: Value, type: ValueType): Value {
  return type === 'number' ? toNumeric(value) : type === 'text' ? String(value) : truthy(value);
}

function createSlots(defs: VariableDef[]): Variables {
  return new Map(defs.map((d) => [d.name, { type: d.type, value: d.value }]));
}

/** Converts a computed value to what the parameter accepts. */
function toParam(field: ParamField, value: Value): unknown {
  if (field.type === 'number') {
    const n = clamp(toNumeric(value), field.min ?? -Infinity, field.max ?? Infinity);
    return field.integer ? Math.round(n) : n;
  }
  if (field.type === 'checkbox') return truthy(value);
  const text = String(value);
  if (field.type === 'select' && !field.options.some((o) => o.value === text)) {
    throw new Error(`"${text}" is not an option for ${field.label}. Use ${field.options.map((o) => `"${o.value}"`).join(', ')}.`);
  }
  if (field.type === 'color' && !parseHexColor(text)) throw new Error(`"${text}" is not a colour. Use a value like "#ff0000".`);
  return text;
}

export class MacroEngine {
  private readonly scripts: Map<string, { script: ScriptRef; byId: Map<string, ActionInstance> }>;
  private shared: Variables = new Map();
  /** Scripts currently being executed, main script first. */
  private readonly frames: Frame[] = [];
  private ticks = 0;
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
    this.scripts = new Map(listScripts(macro).map((script) => [script.info.id, { script, byId: new Map(script.body.actions.map((a) => [a.id, a])) }]));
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

  private get frame(): Frame {
    return this.frames[this.frames.length - 1];
  }

  /** Keeps long stretches without waits stoppable. */
  private async breathe(): Promise<void> {
    this.ticks += 1;
    if (this.host.yield && this.ticks % YIELD_EVERY === 0) await this.host.yield();
    this.checkAbort();
  }

  /* ---- Variables ---- */

  private slot(name: string): Slot | undefined {
    return this.frame.locals.get(name) ?? this.shared.get(name);
  }

  private evaluate(source: string): Value {
    return evaluateExpression(source, { get: (name) => this.slot(name)?.value, rng: () => this.host.rng() });
  }

  private setVariable(name: string, value: Value): Value {
    const slot = this.slot(name);
    if (!slot) throw new Error(`Unknown variable "${name}".`);
    slot.value = convert(value, slot.type);
    return slot.value;
  }

  private snapshot(): VariableSnapshot[] {
    const { locals } = this.frame;
    const list = (vars: Variables, shared: boolean): VariableSnapshot[] =>
      [...vars].map(([name, s]) => ({ name, value: typeof s.value === 'string' ? s.value.slice(0, 200) : s.value, shared }));
    return [...list(locals, false), ...list(this.shared, true).filter((v) => !locals.has(v.name))];
  }

  /** Parameters of a step with computed ones evaluated. */
  private resolveParams(action: ActionInstance, def: ActionDefinition): Params {
    const bound = Object.entries(action.bindings ?? {});
    if (bound.length === 0) return action.params;
    try {
      const params = { ...action.params };
      for (const [key, source] of bound) {
        const field = def.params.find((f) => f.key === key);
        if (field) params[key] = toParam(field, this.evaluate(source));
      }
      const problem = def.validate?.(params);
      if (problem) throw new Error(problem);
      return params;
    } catch (err) {
      throw this.stepError(action, def.title, err);
    }
  }

  private stepError(action: ActionInstance, title: string, err: unknown): EngineError {
    return err instanceof EngineError ? err : new EngineError(`${title}: ${err instanceof Error ? err.message : String(err)}`, action.id);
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
      if (this.macro.actions.length === 0) throw new EngineError('The macro has no actions to run.', null);
      this.shared = createSlots(this.macro.variables);

      if (repeat === 0) {
        for (;;) {
          this.checkAbort();
          repeats += 1;
          this.repeatIndex = repeats;
          const sig = await this.runScript(this.macro.entry.id, new Map(), 0);
          if (sig === 'stop') break;
          await this.breathe();
          if (repeatDelay > 0) await this.sleep(repeatDelay);
        }
      } else {
        for (let r = 1; r <= repeat; r++) {
          this.checkAbort();
          repeats += 1;
          this.repeatIndex = repeats;
          const sig = await this.runScript(this.macro.entry.id, new Map(), 0);
          if (sig === 'stop') break;
          await this.breathe();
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

  private firstStep(script: ScriptRef): string | null {
    const { actions, connections } = script.body;
    const incoming = new Set(connections.map((c) => c.to));
    const roots = actions.filter((a) => !incoming.has(a.id)).sort((a, b) => a.order - b.order);
    return roots[0]?.id ?? actions[0]?.id ?? null;
  }

  /** Runs a script with fresh local variables. `done` sees them before they are discarded. */
  private async runScript(id: string, args: Map<string, Value>, depth: number, done?: (locals: Variables) => void): Promise<FlowSignal> {
    const { script, byId } = this.scripts.get(id) as { script: ScriptRef; byId: Map<string, ActionInstance> };
    const { inputs, outputs, variables } = script.info;
    const locals = createSlots([...inputs, ...outputs, ...variables]);
    for (const def of inputs) {
      const value = args.get(def.id);
      if (value !== undefined) locals.set(def.name, { type: def.type, value });
    }
    this.frames.push({ script, byId, locals });
    try {
      const signal = await this.runChain(this.firstStep(script), depth);
      done?.(locals);
      return signal;
    } finally {
      this.frames.pop();
    }
  }

  private async execCall(action: ActionInstance, def: ActionDefinition, depth: number): Promise<'normal' | 'stop'> {
    const target = this.scripts.get(callTarget(action))?.script;
    if (!target) throw new EngineError(`${def.title}: the script this step calls no longer exists.`, action.id);
    const { info } = target;
    if (this.frames.some((f) => f.script.info.id === info.id)) {
      const path = [...this.frames.map((f) => f.script.info.name), info.name].join(' → ');
      throw new EngineError(`Recursive call stopped: ${path}.`, action.id);
    }
    try {
      const sources = callMap(action, 'args');
      const args = new Map<string, Value>();
      for (const input of info.inputs) if (sources[input.id]) args.set(input.id, convert(this.evaluate(sources[input.id]), input.type));
      const given = info.inputs.map((i) => `${i.name} = ${literalExpression(args.get(i.id) ?? i.value)}`).join(', ');
      this.host.emit({ type: 'log', level: 'action', message: truncate(`${def.title} ${info.name}(${given})`, 300), nodeId: action.id });

      const returned = new Map<string, Value>();
      const signal = await this.runScript(info.id, args, depth + 1, (locals) => {
        for (const out of info.outputs) returned.set(out.id, (locals.get(out.name) as Slot).value);
      });
      if (signal === 'stop') return 'stop';
      const results = callMap(action, 'results');
      for (const out of info.outputs) if (results[out.id]) this.setVariable(results[out.id], returned.get(out.id) as Value);
      if (info.outputs.length > 0) {
        const values = info.outputs.map((o) => `${o.name} = ${literalExpression(returned.get(o.id) as Value)}`).join(', ');
        this.host.emit({ type: 'log', level: 'info', message: truncate(`${info.name} returned ${values}`, 300), nodeId: action.id });
      }
      return 'normal';
    } catch (err) {
      if (isAbortError(err) || this.stopped) throw err;
      throw this.stepError(action, info.name, err);
    }
  }

  private async runChain(startId: string | null, depth: number): Promise<FlowSignal> {
    if (depth > 256) throw new EngineError('Blocks are nested too deeply (more than 256 levels).', null);
    const { script, byId } = this.frame;
    let current = startId;

    while (current) {
      await this.breathe();
      const action = byId.get(current);
      if (!action) return 'normal';
      const def = getDef(action.type);
      const primary = primaryPort(def);
      const nextId = primary ? (outgoingConnection(script.body, action.id, primary)?.to ?? null) : null;

      if (!action.enabled) {
        current = nextId;
        continue;
      }

      if (this.debug) {
        await this.debug.beforeStep(
          {
            nodeId: action.id,
            depth,
            step: this.steps + 1,
            repeat: this.repeatIndex,
            loops: this.loops.map((l) => ({ ...l })),
            calls: this.frames.map((f) => f.script.info.id)
          },
          this.host.signal,
          () => this.snapshot()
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
        case 'continue':
        case 'return': {
          this.emitNode(action.id, 'enter');
          this.emitNode(action.id, 'exit');
          return def.role;
        }
        case 'call': {
          this.emitNode(action.id, 'enter');
          try {
            if ((await this.execCall(action, def, depth)) === 'stop') return 'stop';
          } finally {
            this.emitNode(action.id, 'exit');
          }
          current = nextId;
          break;
        }
        case 'if': {
          this.emitNode(action.id, 'enter');
          try {
            const res = await this.evalCondition(action.params.condition as Condition | undefined, action.id);
            this.host.emit({ type: 'log', level: 'info', message: `If → ${res.value ? 'Then' : 'Else'} (${res.detail})`, nodeId: action.id });
            const branchStart = outgoingConnection(script.body, action.id, res.value ? 'true' : 'false')?.to ?? null;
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
            signal = await this.execLoop(action, def, depth, frame);
          } finally {
            this.loops.pop();
            this.emitNode(action.id, 'exit');
          }
          if (signal === 'stop' || signal === 'return') return signal;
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

  private async execLoop(action: ActionInstance, def: ActionDefinition, depth: number, frame: LoopFrame): Promise<'normal' | 'return' | 'stop'> {
    const p = this.resolveParams(action, def);
    const mode = toStr(p.mode, 'count');
    const interval = clamp(Math.round(toNumber(p.intervalMs, 0)), 0, 600_000);
    const bodyStart = outgoingConnection(this.frame.script.body, action.id, 'body')?.to ?? null;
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
        if (sig === 'stop' || sig === 'return') return sig;
        if (sig === 'break') break;
        await this.breathe();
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
        if (sig === 'stop' || sig === 'return') return sig;
        if (sig === 'break') break;
        await this.breathe();
        if (interval > 0) await this.sleep(interval);
      }
      return 'normal';
    }

    // Infinite loop: runs until "Exit loop", "End macro", the step limit or the user stops it.
    for (;;) {
      this.checkAbort();
      frame.iteration += 1;
      const sig = await this.runChain(bodyStart, depth + 1);
      if (sig === 'stop' || sig === 'return') return sig;
      if (sig === 'break') break;
      await this.breathe();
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
      const params = this.resolveParams(action, def);
      this.host.emit({ type: 'log', level: 'action', message: `${def.summary(params)}`, nodeId: action.id });
      const ctx: ActionContext = {
        input: this.host.input,
        screen: this.host.screen,
        system: this.host.system,
        sleep: (ms) => this.sleep(ms),
        log: (level, message) => this.host.emit({ type: 'log', level, message, nodeId: action.id }),
        rng: () => this.host.rng(),
        dryRun: this.host.input.name === 'simulated',
        instance: action,
        params,
        evaluate: (source) => this.evaluate(source),
        setVariable: (name, value) => this.setVariable(name, value),
        asset: (id) => this.macro.assets.find((a) => a.id === id)
      };
      await def.execute(ctx, params, action);
    } catch (err) {
      if (isAbortError(err) || this.stopped) throw err;
      throw this.stepError(action, def.title, err);
    } finally {
      this.emitNode(action.id, 'exit');
    }
  }

  private async evalCondition(input: Condition | undefined, nodeId: string | null): Promise<{ value: boolean; detail: string }> {
    const c = normalizeCondition(input);
    if (c.type === 'expr') {
      const source = c.expression ?? '';
      try {
        const value = truthy(this.evaluate(source));
        return { value, detail: `${truncate(source, 80)} is ${value}` };
      } catch (err) {
        throw new EngineError(`Condition: ${err instanceof Error ? err.message : String(err)}`, nodeId);
      }
    }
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
