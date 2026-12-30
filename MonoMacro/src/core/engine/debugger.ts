/**
 * Step debugger for the macro engine (pure TypeScript).
 *
 * The engine awaits `beforeStep` right before every enabled step. The debugger
 * decides whether to pause there (breakpoint, pause request, stepping) and
 * holds the run until a resume command arrives or the run is aborted.
 */
import type { Value } from '../types';
import { createAbortError } from '../util';

export type PauseReason = 'start' | 'breakpoint' | 'step' | 'pause' | 'run-to';

export type ResumeCommand =
  | { type: 'continue' }
  /** Execute one instruction, entering branches and loop bodies. */
  | { type: 'step' }
  /** Execute the current step including everything nested inside it. */
  | { type: 'step-over' }
  /** Continue until the given step is about to run. */
  | { type: 'run-to'; nodeId: string };

export interface LoopFrame {
  nodeId: string;
  iteration: number;
  /** null = no fixed number of iterations (while / infinite loops). */
  total: number | null;
}

export interface StepInfo {
  nodeId: string;
  /** Nesting depth of the step (0 = main timeline). */
  depth: number;
  /** 1-based number of the instruction that is about to run. */
  step: number;
  /** 1-based whole-macro repeat. */
  repeat: number;
  /** Enclosing loops, outermost first. */
  loops: LoopFrame[];
  /** Ids of the scripts being executed, main script first. */
  calls: string[];
}

export interface VariableSnapshot {
  name: string;
  value: Value;
  shared: boolean;
}

export interface PauseInfo extends StepInfo {
  reason: PauseReason;
  /** Variables visible to the step. */
  variables: VariableSnapshot[];
}

export interface DebuggerOptions {
  breakpoints?: Iterable<string>;
  /** Pause before the very first step. */
  pauseAtStart?: boolean;
  now?: () => number;
  onPause?: (info: PauseInfo) => void;
  onResume?: (command: ResumeCommand) => void;
}

export class MacroDebugger {
  private breakpoints: Set<string>;
  private command: ResumeCommand = { type: 'continue' };
  private overDepth = 0;
  private startPending: boolean;
  private pauseRequested = false;
  private current: PauseInfo | null = null;
  private release: (() => void) | null = null;
  private pausedAt = 0;
  private pausedTotal = 0;
  private readonly now: () => number;

  constructor(private readonly options: DebuggerOptions = {}) {
    this.breakpoints = new Set(options.breakpoints ?? []);
    this.startPending = options.pauseAtStart === true;
    this.now = options.now ?? (() => Date.now());
  }

  get paused(): PauseInfo | null {
    return this.current;
  }

  /** True while a step / step-over command is being carried out. */
  get stepping(): boolean {
    return !this.current && (this.command.type === 'step' || this.command.type === 'step-over');
  }

  /** Total time spent paused, including a pause that is still in progress. */
  get pausedMs(): number {
    return this.pausedTotal + (this.current ? this.now() - this.pausedAt : 0);
  }

  setBreakpoints(ids: Iterable<string>): void {
    this.breakpoints = new Set(ids);
  }

  /** Pauses before the next step. */
  requestPause(): void {
    if (!this.current) this.pauseRequested = true;
  }

  /** Resumes a paused run. Returns false when the run is not paused. */
  resume(command: ResumeCommand): boolean {
    if (!this.current || !this.release) return false;
    this.command = command;
    this.overDepth = this.current.depth;
    this.release();
    return true;
  }

  private pauseReason(info: StepInfo): PauseReason | null {
    if (this.breakpoints.has(info.nodeId)) return 'breakpoint';
    if (this.startPending) return 'start';
    if (this.command.type === 'run-to' && this.command.nodeId === info.nodeId) return 'run-to';
    if (this.pauseRequested) return 'pause';
    if (this.command.type === 'step') return 'step';
    if (this.command.type === 'step-over' && info.depth <= this.overDepth) return 'step';
    return null;
  }

  /** Called by the engine. Resolves when the step may run, rejects when the run is aborted. */
  async beforeStep(info: StepInfo, signal: AbortSignal, inspect: () => VariableSnapshot[] = () => []): Promise<void> {
    if (signal.aborted) throw createAbortError();
    const reason = this.pauseReason(info);
    if (!reason) return;

    this.startPending = false;
    this.pauseRequested = false;
    this.command = { type: 'continue' };
    this.current = { ...info, reason, variables: inspect() };
    this.pausedAt = this.now();

    let onAbort: (() => void) | null = null;
    try {
      const released = new Promise<void>((resolve, reject) => {
        this.release = resolve;
        onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      this.options.onPause?.(this.current);
      await released;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      this.pausedTotal += this.now() - this.pausedAt;
      this.current = null;
      this.release = null;
    }
    this.options.onResume?.(this.command);
  }
}
