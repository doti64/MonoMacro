/** Types that the Rust engine (crates/core) and the user interface exchange. */
import type { Params, Value } from '@core/types';

export interface RunResult {
  status: 'success' | 'error' | 'stopped';
  error?: string;
  failedNodeId?: string;
  durationMs: number;
  steps: number;
  repeats: number;
}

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

export interface VariableSnapshot {
  name: string;
  value: Value;
  shared: boolean;
}

export interface PauseInfo {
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
  reason: PauseReason;
  /** Name of the task that the step belongs to, if it is not the main script. */
  task?: string;
  /** Variables visible to the step. */
  variables: VariableSnapshot[];
}

export interface RecordedStep {
  type: string;
  params: Params;
}
