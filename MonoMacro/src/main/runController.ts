/**
 * Runs macros in the main process.
 *
 * - `real` runs drive the Windows input helper (SendInput).
 * - `dry` runs use a simulated input sink (nothing is sent to the OS) while
 *   screen pixel reads still hit the real screen so pixel conditions work.
 */
import { randomUUID } from 'node:crypto';
import { clipboard, ClipboardItem, nativeImage, shell } from 'electron';
import { registerBuiltinActions } from '@core/actions';
import { MacroDebugger } from '@core/engine/debugger';
import { runMacro, type RunResult } from '@core/engine/engine';
import { parseCombo } from '@core/keys';
import { listScripts } from '@core/project';
import type { EngineEvent, EngineHost, InputSink, Macro, MouseButton, ScreenSource, SystemBridge, Vec2 } from '@core/types';
import { createAbortError } from '@core/util';
import { hasBlockingIssues, validateMacro } from '@core/validate';
import type { ActiveRunInfo, DebugCommand, PausedState, RunRequest, RunStartResult, RunStreamEvent } from '@shared/api';
import type { WindowsInputBridge } from './backend/windowsBridge';
import type { Store } from './store';

registerBuiltinActions();

/** Dry-run input sink: remembers simulated input instead of sending it. */
export class SimulatedInput implements InputSink {
  readonly name = 'simulated';
  private cursor: Vec2 = { x: 0, y: 0 };
  readonly log: string[] = [];

  private push(line: string): void {
    this.log.push(line);
    if (this.log.length > 500) this.log.shift();
  }

  async mouseMove(x: number, y: number): Promise<void> {
    this.cursor = { x, y };
    this.push(`move ${x},${y}`);
  }

  async mouseButton(button: MouseButton, down: boolean): Promise<void> {
    this.push(`${down ? 'down' : 'up'} ${button}`);
  }

  async wheel(delta: number): Promise<void> {
    this.push(`wheel ${delta}`);
  }

  async key(vk: number, down: boolean, extended: boolean): Promise<void> {
    this.push(`key ${down ? '+' : '-'}${vk}${extended ? 'e' : ''}`);
  }

  async typeText(text: string, _intervalMs: number): Promise<void> {
    // Dry runs do not wait for simulated typing; the log shows what would be typed.
    this.push(`type ${text}`);
  }

  async cursorPos(): Promise<Vec2> {
    return { ...this.cursor };
  }
}

/** Resolves after `ms` or rejects with an AbortError as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }
    let timer: NodeJS.Timeout | null = null;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function openTarget(target: string): Promise<void> {
  if (/^(https?|mailto):/i.test(target)) {
    await shell.openExternal(target);
    return;
  }
  const err = await shell.openPath(target);
  if (err) throw new Error(`Could not open "${target}": ${err}`);
}

/** True when a step of the macro presses `key` itself, or might because its key is computed. */
function macroUsesKey(macro: Macro, key: string): boolean {
  return listScripts(macro).some((s) =>
    s.body.actions.some((a) => a.bindings?.key !== undefined || (typeof a.params.key === 'string' && parseCombo(a.params.key)?.key.name === key))
  );
}

/** Which global debug hotkeys should currently be registered. */
export interface DebugHotkeys {
  /** F7 — pause / continue. */
  pause: boolean;
  /** F10 / Shift+F10 — step / step over. */
  step: boolean;
}

interface ActiveRun {
  info: ActiveRunInfo;
  macro: Macro;
  debug: MacroDebugger;
  controller: AbortController;
  sim: SimulatedInput | null;
}

export class RunController {
  private active: ActiveRun | null = null;

  constructor(
    private readonly store: Store,
    private readonly bridge: WindowsInputBridge,
    private readonly send: (event: RunStreamEvent) => void,
    private readonly setHotkeys: (keys: DebugHotkeys) => void = () => undefined
  ) {}

  getActive(): ActiveRunInfo | null {
    return this.active ? { ...this.active.info } : null;
  }

  async start(req: RunRequest): Promise<RunStartResult> {
    if (this.active) return { ok: false, error: 'A macro is already running. Stop it before starting another.' };

    const macro: Macro | null = req.macro ?? this.store.getMacro(req.macroId);
    if (!macro) return { ok: false, error: 'The macro could not be found. It may have been deleted.' };
    if (macro.id !== req.macroId) return { ok: false, error: 'The macro data does not match the requested macro.' };

    const issues = validateMacro(macro);
    if (hasBlockingIssues(issues)) {
      const first = issues.find((i) => i.level === 'error');
      return { ok: false, error: first?.message ?? 'The macro has errors that must be fixed first.' };
    }
    if (!macro.actions.some((a) => a.enabled)) {
      return { ok: false, error: 'All steps are disabled. Enable at least one step to run the macro.' };
    }

    if (req.mode === 'real') {
      try {
        await this.bridge.ensureReady();
      } catch (err) {
        return { ok: false, error: `Real input is unavailable: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (this.active) return { ok: false, error: 'A macro is already running. Stop it before starting another.' };
    }

    const info: ActiveRunInfo = {
      runId: randomUUID(),
      macroId: req.macroId,
      macroName: macro.name,
      mode: req.mode,
      source: req.source,
      startedAt: Date.now()
    };
    const controller = new AbortController();
    const sim = req.mode === 'dry' ? new SimulatedInput() : null;
    const startedAt = info.startedAt;
    const debug: MacroDebugger = new MacroDebugger({
      breakpoints: req.debug?.breakpoints,
      pauseAtStart: req.debug?.pauseAtStart,
      onPause: (pause) => {
        const state: PausedState = { ...pause, elapsedMs: Date.now() - startedAt - debug.pausedMs, cursor: null };
        this.send({ type: 'paused', runId: info.runId, state });
        this.syncHotkeys();
        // The cursor lookup may take a moment for real input; never hold the pause for it.
        const at = debug.paused;
        void (sim ?? this.bridge).cursorPos().then(
          (cursor) => {
            if (at && debug.paused === at) this.send({ type: 'paused', runId: info.runId, state: { ...state, cursor } });
          },
          () => undefined
        );
      },
      onResume: () => {
        this.send({ type: 'resumed', runId: info.runId, stepping: debug.stepping, pausedMs: debug.pausedMs });
        this.syncHotkeys();
      }
    });
    this.active = { info, macro, debug, controller, sim };
    this.syncHotkeys();
    this.send({ type: 'started', ...info });
    void this.execute(macro, info, controller, sim, debug);
    return { ok: true, runId: info.runId };
  }

  /** Pauses, continues or steps the active run. */
  debug(command: DebugCommand): void {
    const dbg = this.active?.debug;
    if (!dbg) return;
    if (command.type === 'pause') dbg.requestPause();
    else dbg.resume(command);
  }

  setBreakpoints(ids: string[]): void {
    this.active?.debug.setBreakpoints(ids);
  }

  /**
   * Global hotkeys swallow the key for every other app, including input sent by
   * the macro. They are therefore only held while useful, and never while a
   * macro that presses the same key is running.
   */
  private syncHotkeys(): void {
    const run = this.active;
    if (!run) {
      this.setHotkeys({ pause: false, step: false });
      return;
    }
    const paused = run.debug.paused !== null;
    this.setHotkeys({
      pause: paused || (run.info.source !== 'home' && !macroUsesKey(run.macro, 'F7')),
      step: paused || (run.debug.stepping && !macroUsesKey(run.macro, 'F10'))
    });
  }

  /** Requests the active run to stop. Resolves immediately; `finished` arrives as an event. */
  stop(): void {
    this.active?.controller.abort();
  }

  isRunning(): boolean {
    return this.active !== null;
  }

  private async execute(macro: Macro, info: ActiveRunInfo, controller: AbortController, sim: SimulatedInput | null, debug: MacroDebugger): Promise<void> {
    const startedAt = info.startedAt;
    /** Run time without the time spent paused in the debugger. */
    const elapsed = (): number => Date.now() - startedAt - debug.pausedMs;
    const dry = info.mode === 'dry';
    const input: InputSink = sim ?? this.bridge;
    const screen: ScreenSource = {
      getPixel: (x, y) => this.bridge.getPixel(x, y),
      size: () => this.bridge.size()
    };
    const system: SystemBridge = dry
      ? {
          open: async (target) => {
            this.send({ type: 'log', runId: info.runId, level: 'info', message: `Dry run: skipped opening "${target}"`, elapsedMs: elapsed() });
          },
          clipboardWrite: async (text) => {
            this.send({ type: 'log', runId: info.runId, level: 'info', message: `Dry run: skipped copying ${text.length} character(s) to the clipboard`, elapsedMs: elapsed() });
          },
          clipboardImage: async (asset) => {
            this.send({ type: 'log', runId: info.runId, level: 'info', message: `Dry run: skipped copying the image "${asset.name}" to the clipboard`, elapsedMs: elapsed() });
          }
        }
      : {
          open: openTarget,
          clipboardWrite: async (text) => {
            await clipboard.writeText(text);
          },
          clipboardImage: async (asset) => {
            const image = nativeImage.createFromBuffer(Buffer.from(asset.data, 'base64'));
            if (image.isEmpty()) throw new Error(`"${asset.name}" is not a readable image.`);
            const png = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
            await clipboard.write([new ClipboardItem({ 'image/png': png })]);
          }
        };

    const onEngineEvent = (ev: EngineEvent): void => {
      if (ev.type === 'node') {
        this.send({ type: 'node', runId: info.runId, nodeId: ev.nodeId, phase: ev.phase });
      } else {
        this.send({ type: 'log', runId: info.runId, level: ev.level, message: ev.message, nodeId: ev.nodeId, elapsedMs: elapsed() });
      }
    };

    const host: EngineHost = {
      input,
      screen,
      system,
      now: () => Date.now() - debug.pausedMs,
      sleep: (ms, signal) => abortableSleep(ms, signal ?? controller.signal),
      rng: () => Math.random(),
      signal: controller.signal,
      yield: () => new Promise((resolve) => setImmediate(resolve)),
      emit: onEngineEvent
    };

    let result: RunResult;
    try {
      result = await runMacro(macro, host, { debug });
    } catch (err) {
      result = {
        status: controller.signal.aborted ? 'stopped' : 'error',
        error: controller.signal.aborted ? undefined : err instanceof Error ? err.message : String(err),
        durationMs: elapsed(),
        steps: 0,
        repeats: 0
      };
    }

    this.active = null;
    this.syncHotkeys();
    try {
      this.store.recordRun(info.macroId, result.status);
    } catch {
      /* Stats persistence must never break the run flow. */
    }
    this.send({
      type: 'finished',
      runId: info.runId,
      macroId: info.macroId,
      macroName: info.macroName,
      mode: info.mode,
      source: info.source,
      result
    });
  }
}
