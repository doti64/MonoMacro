import type { EngineEvent, EngineHost, InputSink, Macro, MouseButton, ScreenSource, SystemBridge } from '@core/types';
import { emptyProject } from '@core/project';
import { createAbortError } from '@core/util';

export interface VirtualHostOptions {
  rng?: number[];
  pixel?: (x: number, y: number) => { r: number; g: number; b: number };
  onOp?: (host: VirtualHost, op: string) => void;
  signal?: AbortSignal;
}

/** Deterministic host with a virtual clock — no real timers are used. */
export class VirtualHost implements EngineHost {
  time = 1_000_000;
  ops: string[] = [];
  events: EngineEvent[] = [];
  cursor = { x: 0, y: 0 };
  signal: AbortSignal;
  private rngValues: number[];
  private rngIndex = 0;
  private pixelFn: (x: number, y: number) => { r: number; g: number; b: number };
  private onOp?: (host: VirtualHost, op: string) => void;
  typeDelayTime = 0;

  input: InputSink;
  screen: ScreenSource;
  system: SystemBridge;

  constructor(options: VirtualHostOptions = {}) {
    this.rngValues = options.rng ?? [];
    this.pixelFn = options.pixel ?? (() => ({ r: 0, g: 0, b: 0 }));
    this.onOp = options.onOp;
    this.signal = options.signal ?? new AbortController().signal;

    this.input = {
      name: 'simulated',
      mouseMove: async (x, y) => {
        this.cursor = { x, y };
        this.record(`move ${x},${y}`);
      },
      mouseButton: async (b: MouseButton, down: boolean) => {
        this.record(`${down ? 'down' : 'up'} ${b}`);
      },
      wheel: async (delta) => {
        this.record(`wheel ${delta}`);
      },
      key: async (vk, down, extended) => {
        this.record(`key ${down ? '+' : '-'}${vk}${extended ? 'e' : ''}`);
      },
      typeText: async (text, intervalMs) => {
        this.record(`type ${text}`);
        this.time += intervalMs * [...text].length;
      },
      cursorPos: async () => ({ ...this.cursor })
    };

    this.screen = {
      getPixel: async (x, y) => {
        this.record(`pixel ${x},${y}`);
        return this.pixelFn(x, y);
      },
      size: async () => ({ width: 1920, height: 1080 })
    };

    this.system = {
      open: async (target) => {
        this.record(`open ${target}`);
      },
      clipboardWrite: async (text) => {
        this.record(`clipboard ${text}`);
      },
      clipboardImage: async (asset) => {
        this.record(`clipboard image ${asset.name}`);
      }
    };
  }

  private record(op: string): void {
    this.ops.push(op);
    this.onOp?.(this, op);
  }

  now = (): number => this.time;

  sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) throw createAbortError();
    this.time += ms;
    // Yield once so abort triggers scheduled from other code can run.
    await Promise.resolve();
    if (signal?.aborted) throw createAbortError();
  };

  rng = (): number => {
    if (this.rngValues.length === 0) return 0.5;
    const v = this.rngValues[this.rngIndex % this.rngValues.length];
    this.rngIndex += 1;
    return v;
  };

  emit = (event: EngineEvent): void => {
    this.events.push(event);
  };

  logs(): Array<{ level: string; message: string; nodeId?: string }> {
    return this.events.filter((e): e is Extract<EngineEvent, { type: 'log' }> => e.type === 'log');
  }

  async advance(ms: number): Promise<void> {
    this.time += ms;
    await Promise.resolve();
  }
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = hex.replace('#', '');
  return { r: parseInt(m.slice(0, 2), 16), g: parseInt(m.slice(2, 4), 16), b: parseInt(m.slice(4, 6), 16) };
}

export function macroOf(partial: Partial<Macro>): Macro {
  return {
    id: 'm_test',
    name: 'Test macro',
    description: '',
    icon: 'terminal',
    iconColor: '#2ee6a6',
    tags: [],
    folderId: null,
    favorite: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    settings: { repeat: 1, repeatDelayMs: 0 },
    ...emptyProject(),
    actions: [],
    connections: [],
    groups: [],
    view: { advanced: { panX: 0, panY: 0, zoom: 1 } },
    stats: { runs: 0, lastRunAt: null, lastRunStatus: null },
    ...partial
  };
}
