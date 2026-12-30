/**
 * Converts raw input events (from the global recorder hooks) into editable
 * macro actions: mouse moves, clicks, drags, wheel scrolling and key presses.
 */
import { MODIFIER_ORDER, normalizeVk, vkToKeyName } from './keys';
import type { MouseButton, Params } from './types';

export type RawInputEvent =
  | { type: 'key'; vk: number; extended: boolean; down: boolean; time: number }
  | { type: 'move'; x: number; y: number; time: number }
  | { type: 'button'; button: MouseButton; down: boolean; x: number; y: number; time: number }
  | { type: 'wheel'; delta: number; x: number; y: number; time: number };

export interface RecordedStep {
  type: string;
  params: Params;
}

export interface TimedStep {
  /** Timestamp (ms, on the recorder clock) of the last raw event this step came from. */
  time: number;
  step: RecordedStep;
}

export interface RecorderOptions {
  /** VK codes that should never be recorded (reserved hotkeys). */
  ignoreKeys?: number[];
    doubleClickMs?: number;
}

const MOD_VKS = new Set([0x10, 0x11, 0x12, 0x5b]);
const MOVE_PAUSE_MS = 140;
const DRAG_THRESHOLD = 5;
const WHEEL_IDLE_MS = 280;

interface ModState {
  name: string;
  downTime: number;
  used: boolean;
}

interface PendingKey {
  vk: number;
  name: string;
  mods: string[];
  downTime: number;
}

interface MovePath {
  startTime: number;
  lastTime: number;
  lastX: number;
  lastY: number;
}

interface ButtonState {
  downTime: number;
  x: number;
  y: number;
  moved: boolean;
}

interface PendingClick {
  button: MouseButton;
  x: number;
  y: number;
  count: number;
  holdMs: number;
  intervalMs: number;
  downTime: number;
  lastTime: number;
}

interface PendingWheel {
  direction: 'up' | 'down';
  amount: number;
  lastTime: number;
}

export class RecorderConverter {
  private ignoreKeys: Set<number>;
  private doubleClickMs: number;
  private mods = new Map<number, ModState>();
  private pendingKey: PendingKey | null = null;
  private movePath: MovePath | null = null;
  private buttons = new Map<MouseButton, ButtonState>();
  private pendingClick: PendingClick | null = null;
  private extendingClick = false;
  private pendingWheel: PendingWheel | null = null;

  constructor(options: RecorderOptions = {}) {
    this.ignoreKeys = new Set((options.ignoreKeys ?? []).map(normalizeVk));
    this.doubleClickMs = options.doubleClickMs ?? 450;
  }

  reset(): void {
    this.mods.clear();
    this.pendingKey = null;
    this.movePath = null;
    this.buttons.clear();
    this.pendingClick = null;
    this.extendingClick = false;
    this.pendingWheel = null;
  }

  /** Feeds one raw event; returns zero or more completed actions. */
  feed(ev: RawInputEvent): TimedStep[] {
    const out: TimedStep[] = [];
    switch (ev.type) {
      case 'move':
        this.onMove(ev, out);
        break;
      case 'button':
        if (ev.down) this.onButtonDown(ev, out);
        else this.onButtonUp(ev, out);
        break;
      case 'wheel':
        this.onWheel(ev, out);
        break;
      case 'key':
        this.onKey(ev, out);
        break;
    }
    return out;
  }

  /** Periodically called by the host so pauses in mouse movement / clicks are flushed. */
  tick(now: number): TimedStep[] {
    const out: TimedStep[] = [];
    this.flushTimed(out, now, false);
    return out;
  }

  /**
   * Flushes everything still buffered. When `cutoff` is provided, buffered
   * gestures that ended after the cutoff are dropped (used when recording is
   * stopped from the app UI so the Stop-button click is not recorded).
   */
  flush(now: number, cutoff?: number): TimedStep[] {
    const out: TimedStep[] = [];
    this.flushTimed(out, now, true, cutoff);
    this.reset();
    return out;
  }

  /* ------------------------------------------------------------------ */

  private push(out: TimedStep[], time: number, type: string, params: Params): void {
    out.push({ time, step: { type, params } });
  }

  private flushTimed(out: TimedStep[], now: number, force: boolean, cutoff?: number): void {
    if (this.movePath && (force || now - this.movePath.lastTime > MOVE_PAUSE_MS)) {
      if (cutoff === undefined || this.movePath.lastTime <= cutoff) this.emitMove(out);
      else this.movePath = null;
    }
    if (this.pendingClick && (force || now - this.pendingClick.lastTime > this.doubleClickMs)) {
      if (cutoff === undefined || this.pendingClick.lastTime <= cutoff) this.emitClick(out);
      else this.pendingClick = null;
    }
    if (this.pendingWheel && (force || now - this.pendingWheel.lastTime > WHEEL_IDLE_MS)) {
      if (cutoff === undefined || this.pendingWheel.lastTime <= cutoff) this.emitWheel(out);
      else this.pendingWheel = null;
    }
  }

  private emitMove(out: TimedStep[]): void {
    const mp = this.movePath;
    if (!mp) return;
    this.movePath = null;
    const raw = Math.round(mp.lastTime - mp.startTime);
    const duration = raw < 16 ? 0 : raw;
    this.push(out, mp.lastTime, 'mouse.move', { x: Math.round(mp.lastX), y: Math.round(mp.lastY), duration, curve: 'smooth' });
  }

  private emitClick(out: TimedStep[]): void {
    const c = this.pendingClick;
    if (!c) return;
    this.pendingClick = null;
    this.extendingClick = false;
    this.push(out, c.lastTime, 'mouse.click', {
      button: c.button,
      count: c.count,
      holdMs: Math.max(0, Math.round(c.holdMs)),
      intervalMs: Math.max(0, Math.round(c.intervalMs)),
      moveFirst: false,
      x: Math.round(c.x),
      y: Math.round(c.y)
    });
  }

  private emitWheel(out: TimedStep[]): void {
    const w = this.pendingWheel;
    if (!w) return;
    this.pendingWheel = null;
    this.push(out, w.lastTime, 'mouse.scroll', { direction: w.direction, amount: Math.max(1, Math.round(w.amount)), intervalMs: 30 });
  }

  private flushAllBeforeGesture(out: TimedStep[], time: number): void {
    // A click or wheel burst that was still pending belongs before the new gesture.
    if (this.pendingClick) this.emitClick(out);
    if (this.pendingWheel) this.emitWheel(out);
    void time;
  }

  private onMove(ev: Extract<RawInputEvent, { type: 'move' }>, out: TimedStep[]): void {
    if (this.movePath && ev.time - this.movePath.lastTime > MOVE_PAUSE_MS) {
      this.emitMove(out);
    }
    if (!this.movePath) {
      this.movePath = { startTime: ev.time, lastTime: ev.time, lastX: ev.x, lastY: ev.y };
    } else {
      this.movePath.lastTime = ev.time;
      this.movePath.lastX = ev.x;
      this.movePath.lastY = ev.y;
    }
    for (const b of this.buttons.values()) {
      if (Math.abs(ev.x - b.x) > DRAG_THRESHOLD || Math.abs(ev.y - b.y) > DRAG_THRESHOLD) b.moved = true;
    }
  }

  private onButtonDown(ev: Extract<RawInputEvent, { type: 'button' }>, out: TimedStep[]): void {
    // Finish the movement that brought the cursor here.
    if (this.movePath) this.emitMove(out);
    if (this.pendingClick) {
      const c = this.pendingClick;
      const compatible =
        c.button === ev.button && ev.time - c.lastTime <= this.doubleClickMs && Math.abs(ev.x - c.x) <= 6 && Math.abs(ev.y - c.y) <= 6;
      if (compatible) {
        this.extendingClick = true;
      } else {
        this.emitClick(out);
        this.extendingClick = false;
      }
    }
    if (this.pendingWheel) this.emitWheel(out);
    this.buttons.set(ev.button, { downTime: ev.time, x: ev.x, y: ev.y, moved: false });
  }

  private onButtonUp(ev: Extract<RawInputEvent, { type: 'button' }>, out: TimedStep[]): void {
    const state = this.buttons.get(ev.button);
    if (!state) return;
    this.buttons.delete(ev.button);
    const hold = Math.max(0, ev.time - state.downTime);

    if (state.moved) {
      // Drag gesture: press, move to the end position, release.
      this.extendingClick = false;
      this.movePath = null;
      this.push(out, state.downTime, 'mouse.down', { button: ev.button });
      const duration = Math.max(20, Math.round(hold));
      this.push(out, ev.time, 'mouse.move', { x: Math.round(ev.x), y: Math.round(ev.y), duration, curve: 'smooth' });
      this.push(out, ev.time, 'mouse.up', { button: ev.button });
      return;
    }

    if (this.extendingClick && this.pendingClick) {
      const c = this.pendingClick;
      const gap = Math.max(0, state.downTime - c.lastTime);
      c.count += 1;
      c.intervalMs = c.count === 2 ? gap : c.intervalMs;
      c.holdMs = c.holdMs * 0.6 + hold * 0.4;
      c.lastTime = ev.time;
      this.extendingClick = false;
      return;
    }

    this.extendingClick = false;
    this.pendingClick = {
      button: ev.button,
      x: state.x,
      y: state.y,
      count: 1,
      holdMs: hold,
      intervalMs: 80,
      downTime: state.downTime,
      lastTime: ev.time
    };
  }

  private onWheel(ev: Extract<RawInputEvent, { type: 'wheel' }>, out: TimedStep[]): void {
    if (this.pendingClick) this.emitClick(out);
    const dir: 'up' | 'down' = ev.delta > 0 ? 'up' : 'down';
    const notches = Math.max(1, Math.round(Math.abs(ev.delta) / 120));
    if (this.pendingWheel && (this.pendingWheel.direction !== dir || ev.time - this.pendingWheel.lastTime > 400)) {
      this.emitWheel(out);
    }
    if (!this.pendingWheel) this.pendingWheel = { direction: dir, amount: notches, lastTime: ev.time };
    else {
      this.pendingWheel.amount += notches;
      this.pendingWheel.lastTime = ev.time;
    }
  }

  private onKey(ev: Extract<RawInputEvent, { type: 'key' }>, out: TimedStep[]): void {
    const vk = normalizeVk(ev.vk);
    if (this.ignoreKeys.has(vk)) return;
    const name = vkToKeyName(ev.vk, ev.extended);
    if (!name) return;

    this.flushAllBeforeGesture(out, ev.time);
    if (this.movePath) this.emitMove(out);

    if (MOD_VKS.has(vk)) {
      if (ev.down) {
        if (!this.mods.has(vk) && !this.pendingKey) {
          this.mods.set(vk, { name, downTime: ev.time, used: false });
        }
      } else {
        const m = this.mods.get(vk);
        this.mods.delete(vk);
        if (m && !m.used && !this.pendingKey) {
          this.push(out, ev.time, 'key.press', { key: m.name, holdMs: Math.max(0, Math.round(ev.time - m.downTime)) });
        }
      }
      return;
    }

    if (ev.down) {
      if (this.pendingKey) {
        if (this.pendingKey.vk === vk) return; // auto-repeat
        // Rollover: finish the previous key first.
        this.push(out, ev.time, 'key.press', { key: this.comboOf(this.pendingKey), holdMs: Math.max(0, Math.round(ev.time - this.pendingKey.downTime)) });
        this.pendingKey = null;
      }
      for (const m of this.mods.values()) m.used = true;
      const modNames = MODIFIER_ORDER.filter((n) => [...this.mods.values()].some((m) => m.name === n));
      this.pendingKey = { vk, name, mods: modNames, downTime: ev.time };
    } else if (this.pendingKey && this.pendingKey.vk === vk) {
      const pk = this.pendingKey;
      this.pendingKey = null;
      this.push(out, ev.time, 'key.press', { key: this.comboOf(pk), holdMs: Math.max(0, Math.round(ev.time - pk.downTime)) });
    }
  }

  private comboOf(pk: PendingKey): string {
    return [...pk.mods, pk.name].join('+');
  }
}
