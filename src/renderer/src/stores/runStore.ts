/**
 * Live run state. A single run can be active at a time; the main process
 * streams `started` / `node` / `log` / `finished` events which are folded
 * into this store for the editor log panel, canvas highlighting and the
 * home screen run banner.
 */
import { create } from 'zustand';
import type { LogLevel } from '@core/types';
import type { RunResult } from '@core/engine/engine';
import type { ActiveRunInfo, RunMode, RunRequest, RunSource, RunStreamEvent } from '@shared/api';
import { toast, toastError, useAppStore } from './appStore';
import { useEditorStore } from './editorStore';

const api = window.monomacro;

export type RunLogKind = LogLevel | 'system';

export interface RunLogEntry {
  id: number;
  kind: RunLogKind;
  message: string;
  nodeId?: string;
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
  activeNodeId: string | null;
  panelOpen: boolean;
  starting: boolean;
  handleEvent: (ev: RunStreamEvent) => void;
  startRun: (req: RunRequest) => Promise<boolean>;
  stopRun: () => Promise<void>;
  clearLogs: () => void;
  setPanelOpen: (open: boolean) => void;
}

let logSeq = 0;
const MAX_LOGS = 600;

function pushLog(logs: RunLogEntry[], entry: Omit<RunLogEntry, 'id' | 'time'>): RunLogEntry[] {
  const next = [...logs, { ...entry, id: ++logSeq, time: Date.now() }];
  return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
}

function describeResult(f: FinishedRun): string {
  const r = f.result;
  if (r.status === 'success') return `Finished in ${formatMs(r.durationMs)} · ${r.steps} step${r.steps === 1 ? '' : 's'}${r.repeats > 1 ? ` · ${r.repeats} repeats` : ''}`;
  if (r.status === 'stopped') return `Stopped after ${formatMs(r.durationMs)} · ${r.repeats} repeat${r.repeats === 1 ? '' : 's'}`;
  return `Failed after ${formatMs(r.durationMs)}: ${r.error ?? 'Unknown error'}`;
}

import { formatMs } from '@core/util';

export const useRunStore = create<RunState>((set, get) => ({
  info: null,
  logs: [],
  finished: null,
  activeNodeId: null,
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
        set({
          info,
          activeNodeId: null,
          finished: null,
          panelOpen: true,
          logs: pushLog([], {
            kind: 'system',
            message: `${ev.mode === 'dry' ? 'Dry run' : 'Live run'} started — ${ev.macroName}`
          })
        });
        return;
      }
      case 'node': {
        if (!state.info || state.info.runId !== ev.runId) return;
        if (ev.phase === 'enter') set({ activeNodeId: ev.nodeId });
        else if (state.activeNodeId === ev.nodeId) set({ activeNodeId: null });
        return;
      }
      case 'log': {
        if (state.info && state.info.runId !== ev.runId) return;
        set({
          logs: pushLog(state.logs, {
            kind: ev.level,
            message: ev.message,
            nodeId: ev.nodeId,
            elapsedMs: ev.elapsedMs
          })
        });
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
        set({ info: null, activeNodeId: null, finished, logs, panelOpen: true });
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

  clearLogs() {
    set({ logs: [] });
  },

  setPanelOpen(open) {
    set({ panelOpen: open });
  }
}));
