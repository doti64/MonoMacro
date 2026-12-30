/**
 * Live run state. A single run can be active at a time; the app
 * streams `started` / `node` / `log` / `finished` events which are folded
 * into this store for the editor log panel, canvas highlighting and the
 * home screen run banner.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { stepLabels } from '@core/project';
import { formatRunLog, runLogFileName } from '@core/runLog';
import { formatMs } from '@core/util';
import type { LogLevel } from '@core/types';
import type { RunResult } from '@shared/engine';
import type { ActiveRunInfo, ActiveTask, DebugCommand, PausedState, RunMode, RunRequest, RunSource, RunStreamEvent } from '@shared/api';
import { toast, toastError, useAppStore } from './appStore';
import { useEditorStore } from './editorStore';

const api = window.monomacro;

export type RunLogKind = LogLevel | 'system';

export interface RunLogEntry {
  id: number;
  kind: RunLogKind;
  message: string;
  nodeId?: string;
  /** Name of the task; none for the main script. */
  task?: string;
  elapsedMs?: number;
  time: number;
}

export interface FinishedRun {
  macroId: string;
  macroName: string;
  mode: RunMode;
  source: RunSource;
  result: RunResult;
}

interface RunState {
  info: ActiveRunInfo | null;
  logs: RunLogEntry[];
  finished: FinishedRun | null;
  /** Steps that are being executed, one for the main script and each task. */
  activeNodes: ReadonlySet<string>;
  tasks: ActiveTask[];
  /** Set while the debugger holds the run before a step. */
  paused: PausedState | null;
  /** A step command is being carried out. */
  stepping: boolean;
  /** Pause was requested but the current step is still running. */
  pausePending: boolean;
  /** Total time the current run has spent paused. */
  pausedMs: number;
  /** The run the log belongs to. */
  lastRun: ActiveRunInfo | null;
  finishedAt: number;
  panelOpen: boolean;
  starting: boolean;
  handleEvent: (ev: RunStreamEvent) => void;
  handleEvents: (events: RunStreamEvent[]) => void;
  startRun: (req: RunRequest) => Promise<boolean>;
  stopRun: () => Promise<void>;
  stopTask: (id: number) => Promise<void>;
  debugCommand: (command: DebugCommand) => Promise<void>;
  clearLogs: () => void;
  setPanelOpen: (open: boolean) => void;
}

let logSeq = 0;
/** Entries kept in the store and rendered. */
const MAX_LOGS = 600;
/** Entries kept for saving / copying the log. */
const MAX_HISTORY = 50_000;
let history: RunLogEntry[] = [];
let historyDropped = 0;

function resetHistory(): void {
  history = [];
  historyDropped = 0;
}

function pushLog(logs: RunLogEntry[], fields: Omit<RunLogEntry, 'id' | 'time'> & { time?: number }): RunLogEntry[] {
  const entry: RunLogEntry = { ...fields, id: ++logSeq, time: fields.time ?? Date.now() };
  history.push(entry);
  if (history.length > MAX_HISTORY) {
    // Drop in chunks so long runs do not shift the whole array on every entry.
    historyDropped += history.splice(0, 5_000).length;
  }
  const next = [...logs, entry];
  return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
}

type LogEvent = Extract<RunStreamEvent, { type: 'log' }>;

/** Adds many lines at once: copies and renders the list only once. */
function pushLogs(logs: RunLogEntry[], events: LogEvent[]): RunLogEntry[] {
  const entries = events.map((ev): RunLogEntry => ({ id: ++logSeq, kind: ev.level, message: ev.message, nodeId: ev.nodeId, task: ev.task, elapsedMs: ev.elapsedMs, time: ev.time }));
  for (const entry of entries) history.push(entry);
  if (history.length > MAX_HISTORY) {
    historyDropped += history.length - (MAX_HISTORY - 5_000);
    history = history.slice(-(MAX_HISTORY - 5_000));
  }
  return logs.concat(entries).slice(-MAX_LOGS);
}

function describeResult(f: FinishedRun): string {
  const r = f.result;
  if (r.status === 'success') return `Finished in ${formatMs(r.durationMs)} · ${r.steps} step${r.steps === 1 ? '' : 's'}${r.repeats > 1 ? ` · ${r.repeats} repeats` : ''}`;
  if (r.status === 'stopped') return `Stopped after ${formatMs(r.durationMs)} · ${r.repeats} repeat${r.repeats === 1 ? '' : 's'}`;
  return `Failed after ${formatMs(r.durationMs)}: ${r.error ?? 'Unknown error'}`;
}

const PAUSE_NOTES: Partial<Record<PausedState['reason'], string>> = {
  start: 'Debugger ready — paused before the first step',
  breakpoint: 'Paused at breakpoint',
  pause: 'Paused',
  'run-to': 'Paused at the selected step'
};

const IDLE = { activeNodes: new Set<string>(), tasks: [] as ActiveTask[] };
const NOT_PAUSED = { paused: null, stepping: false, pausePending: false };

export const useRunStore = create<RunState>((set, get) => ({
  info: null,
  logs: [],
  finished: null,
  ...IDLE,
  ...NOT_PAUSED,
  pausedMs: 0,
  lastRun: null,
  finishedAt: 0,
  panelOpen: false,
  starting: false,

  handleEvent(ev) {
    const state = get();
    switch (ev.type) {
      case 'started': {
        if (state.info && state.info.runId === ev.runId) return;
        const info: ActiveRunInfo = {
          runId: ev.runId,
          macroId: ev.macroId,
          macroName: ev.macroName,
          mode: ev.mode,
          source: ev.source,
          startedAt: ev.startedAt
        };
        resetHistory();
        set({
          info,
          lastRun: info,
          ...NOT_PAUSED,
          pausedMs: 0,
          ...IDLE,
          finished: null,
          panelOpen: true,
          logs: pushLog([], {
            kind: 'system',
            message: `${ev.mode === 'dry' ? 'Dry run' : 'Live run'} started — ${ev.macroName}`
          })
        });
        return;
      }
      case 'active': {
        if (!state.info || state.info.runId !== ev.runId) return;
        set({ activeNodes: new Set([ev.nodeId, ...ev.tasks.map((t) => t.nodeId)].filter((id) => id !== null)), tasks: ev.tasks });
        return;
      }
      case 'log': {
        if (state.info && state.info.runId !== ev.runId) return;
        set({ logs: pushLogs(state.logs, [ev]) });
        return;
      }
      case 'paused': {
        if (!state.info || state.info.runId !== ev.runId) return;
        // After the UI was reloaded a pause can arrive twice.
        const repeated = state.paused?.step === ev.state.step;
        const note = repeated ? undefined : PAUSE_NOTES[ev.state.reason];
        set({
          paused: ev.state,
          stepping: false,
          pausePending: false,
          ...(note ? { logs: pushLog(state.logs, { kind: 'system', message: note, nodeId: ev.state.nodeId, task: ev.state.task, elapsedMs: ev.state.elapsedMs }) } : {})
        });
        if (!repeated && useEditorStore.getState().doc?.id === state.info.macroId) useEditorStore.getState().openScriptOf(ev.state.nodeId);
        if (!repeated) window.dispatchEvent(new CustomEvent('mm:debug-focus', { detail: ev.state.nodeId }));
        return;
      }
      case 'resumed': {
        if (!state.info || state.info.runId !== ev.runId) return;
        set({ paused: null, stepping: ev.stepping, pausedMs: ev.pausedMs });
        return;
      }
      case 'finished': {
        const finished: FinishedRun = {
          macroId: ev.macroId,
          macroName: ev.macroName,
          mode: ev.mode,
          source: ev.source,
          result: ev.result
        };
        const logs = pushLog(state.logs, { kind: 'system', message: describeResult(finished), elapsedMs: ev.result.durationMs });
        set({ info: null, ...IDLE, ...NOT_PAUSED, finishedAt: Date.now(), finished, logs, panelOpen: true });
        if (ev.result.status === 'success') {
          toast('success', 'Macro finished', `${ev.macroName} · ${describeResult(finished).toLowerCase()}`);
        } else if (ev.result.status === 'error') {
          toast('error', 'Macro stopped with an error', ev.result.error ?? 'Unknown error');
        } else {
          toast('info', 'Macro stopped', ev.macroName);
        }
        // Stats changed on disk: synchronise the library and the open editor.
        void useEditorStore.getState().syncStatsFromServer();
        void useAppStore.getState().refreshMacros();
        return;
      }
    }
  },

  handleEvents(events) {
    let lines: LogEvent[] = [];
    const flush = (): void => {
      const { info, logs } = get();
      const own = lines.filter((ev) => !info || info.runId === ev.runId);
      if (own.length > 0) set({ logs: pushLogs(logs, own) });
      lines = [];
    };
    for (const ev of events) {
      if (ev.type === 'log') {
        lines.push(ev);
        continue;
      }
      flush();
      get().handleEvent(ev);
    }
    flush();
  },

  async startRun(req) {
    if (get().starting) return false;
    if (get().info) {
      toast('warn', 'A macro is already running', 'Stop it before starting another run.');
      return false;
    }
    set({ starting: true });
    try {
      const res = await api.run.start(req);
      if (!res.ok) {
        toast('error', 'Could not start the macro', res.error ?? 'Unknown error');
        return false;
      }
      return true;
    } catch (err) {
      toastError('Could not start the macro', err);
      return false;
    } finally {
      set({ starting: false });
    }
  },

  async stopRun() {
    if (!get().info) return;
    try {
      await api.run.stop();
    } catch (err) {
      toastError('Could not stop the run', err);
    }
  },

  async stopTask(id) {
    try {
      await api.run.stopTask(id);
    } catch (err) {
      toastError('Could not stop the task', err);
    }
  },

  async debugCommand(command) {
    const state = get();
    if (!state.info) return;
    if (command.type === 'pause' && !state.paused) set({ pausePending: true });
    try {
      await api.run.debug(command);
    } catch (err) {
      set({ pausePending: false });
      toastError('The debugger did not respond', err);
    }
  },

  clearLogs() {
    resetHistory();
    set({ logs: [] });
  },

  setPanelOpen(open) {
    set({ panelOpen: open });
  }
}));

/** Run time in ms (pauses excluded), ticking while a run is active. */
export function useRunElapsed(): number {
  const info = useRunStore((s) => s.info);
  const paused = useRunStore((s) => s.paused);
  const pausedMs = useRunStore((s) => s.pausedMs);
  const finished = useRunStore((s) => s.finished);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!info || paused) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(t);
  }, [info, paused]);

  if (paused) return paused.elapsedMs;
  if (info) return Math.max(0, now - info.startedAt - pausedMs);
  return finished ? finished.result.durationMs : 0;
}

/** The complete log of the last run as plain text (not limited to the entries on screen). */
function runLogText(): { name: string; text: string } | null {
  const { lastRun, info, paused, finished } = useRunStore.getState();
  if (history.length === 0) return null;
  const open = useEditorStore.getState().doc;
  const macro = open && open.id === lastRun?.macroId ? open : useAppStore.getState().macros.find((m) => m.id === lastRun?.macroId);
  const labels = macro ? stepLabels(macro) : new Map<string, string>();
  const macroName = lastRun?.macroName ?? 'Macro';
  const text = formatRunLog(
    history.map((l) => ({ kind: l.kind, message: l.message, time: l.time, elapsedMs: l.elapsedMs, step: l.nodeId ? labels.get(l.nodeId) : undefined, task: l.task })),
    {
      macroName,
      mode: lastRun?.mode,
      startedAt: lastRun?.startedAt,
      status: paused ? 'paused' : info ? 'running' : finished?.result.status,
      dropped: historyDropped
    }
  );
  return { name: runLogFileName(macroName, lastRun?.startedAt ?? Date.now()), text };
}

export async function saveRunLog(): Promise<void> {
  const log = runLogText();
  if (!log) return;
  try {
    const res = await api.files.saveLog(log.name, log.text);
    if (res.error) toast('error', 'Could not save the log', res.error);
    else if (!res.canceled) toast('success', 'Log saved', res.paths[0]);
  } catch (err) {
    toastError('Could not save the log', err);
  }
}

export async function copyRunLog(): Promise<void> {
  const log = runLogText();
  if (!log) return;
  try {
    await navigator.clipboard.writeText(log.text);
    toast('success', 'Log copied');
  } catch (err) {
    toastError('Could not copy the log', err);
  }
}
