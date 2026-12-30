/**
 * Global input recording in the main process.
 *
 * Raw low-level hook events from the recorder helper are converted into
 * macro actions by `RecorderConverter` and streamed to the renderer in small
 * batches. When recording is stopped from the app UI, gestures from the last
 * few hundred milliseconds are dropped so the Stop click is not recorded.
 */
import { newId } from '@core/ids';
import { RecorderConverter, type RawInputEvent, type RecordedStep } from '@core/recorder';
import type { MouseButton } from '@core/types';
import type { RecordStartResult, RecordState, RecordStreamEvent } from '@shared/api';
import { RecorderProcess } from './backend/helper';

/** Time window before the Stop request in which gestures are treated as UI noise. */
const UI_STOP_CUTOFF_MS = 380;
/** Reserved global hotkeys: F8 (stop) and F9 (run). */
const RESERVED_HOTKEY_VKS = [0x77, 0x78];

export class RecordController {
  private proc: RecorderProcess | null = null;
  private converter: RecorderConverter | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private starting: Promise<RecordStartResult> | null = null;
  private state: RecordState = { active: false, sessionId: null, backend: 'hooks' };
  private rawCount = 0;

  constructor(
    private readonly scriptPath: string,
    private readonly send: (event: RecordStreamEvent) => void
  ) {}

  getState(): RecordState {
    return { ...this.state };
  }

  private setState(next: RecordState): void {
    this.state = next;
    this.send({ type: 'state', state: this.getState() });
  }

  start(): Promise<RecordStartResult> {
    if (this.state.active) return Promise.resolve({ ok: true, state: this.getState() });
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<RecordStartResult> {
    const proc = new RecorderProcess(this.scriptPath);
    try {
      await proc.start();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState({ active: false, sessionId: null, backend: 'unavailable', message });
      return { ok: false, error: message, state: this.getState() };
    }

    const sessionId = newId('rec');
    const converter = new RecorderConverter({ ignoreKeys: RESERVED_HOTKEY_VKS });
    this.proc = proc;
    this.converter = converter;
    this.rawCount = 0;

    proc.onEvent = (ev) => this.onRawEvent(converter, sessionId, ev);
    proc.onUnexpectedExit = (reason) => {
      if (this.proc !== proc) return;
      this.finishUnexpected(reason);
    };

    this.tickTimer = setInterval(() => {
      if (this.converter !== converter) return;
      const steps = converter.tick(Date.now());
      if (steps.length > 0) this.emitSteps(sessionId, steps.map((s) => s.step));
    }, 80);

    this.setState({ active: true, sessionId, backend: 'hooks' });
    return { ok: true, state: this.getState() };
  }

  private emitSteps(sessionId: string, steps: RecordedStep[]): void {
    if (steps.length === 0) return;
    this.send({ type: 'steps', sessionId, steps });
  }

  private onRawEvent(converter: RecorderConverter, sessionId: string, ev: Record<string, unknown>): void {
    if (this.converter !== converter) return;
    // Stamp events with the host clock on arrival so timeouts and stop cutoffs
    // are directly comparable.
    const time = Date.now();
    let raw: RawInputEvent | null = null;
    switch (ev.type) {
      case 'key':
        raw = { type: 'key', vk: Number(ev.vk) || 0, extended: ev.extended === true, down: ev.down === true, time };
        break;
      case 'move':
        raw = { type: 'move', x: Number(ev.x) || 0, y: Number(ev.y) || 0, time };
        break;
      case 'button': {
        const button = ev.button === 'right' || ev.button === 'middle' ? (ev.button as MouseButton) : 'left';
        raw = { type: 'button', button, down: ev.down === true, x: Number(ev.x) || 0, y: Number(ev.y) || 0, time };
        break;
      }
      case 'wheel':
        raw = { type: 'wheel', delta: Number(ev.delta) || 0, x: Number(ev.x) || 0, y: Number(ev.y) || 0, time };
        break;
      default:
        return;
    }
    this.rawCount += 1;
    const steps = converter.feed(raw);
    if (steps.length > 0) this.emitSteps(sessionId, steps.map((s) => s.step));
  }

  /** Stops the recorder, dropping gestures that ended within the cutoff window. */
  stop(): void {
    const proc = this.proc;
    const converter = this.converter;
    const sessionId = this.state.sessionId;
    const wasActive = this.state.active;
    this.tickTimer && clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.proc = null;
    this.converter = null;
    if (proc) {
      proc.onEvent = null;
      proc.onUnexpectedExit = null;
      proc.kill();
    }
    if (converter && sessionId) {
      const now = Date.now();
      const steps = converter.flush(now, now - UI_STOP_CUTOFF_MS);
      if (steps.length > 0) this.emitSteps(sessionId, steps.map((s) => s.step));
    }
    if (wasActive) this.setState({ active: false, sessionId: null, backend: 'hooks' });
  }

  private finishUnexpected(reason: string): void {
    const converter = this.converter;
    const sessionId = this.state.sessionId;
    this.tickTimer && clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.proc = null;
    this.converter = null;
    if (converter && sessionId) {
      const steps = converter.flush(Date.now());
      if (steps.length > 0) this.emitSteps(sessionId, steps.map((s) => s.step));
    }
    this.setState({ active: false, sessionId: null, backend: 'unavailable', message: `Input recording stopped unexpectedly (${reason}).` });
  }

  dispose(): void {
    this.tickTimer && clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.proc?.kill();
    this.proc = null;
    this.converter = null;
  }
}
