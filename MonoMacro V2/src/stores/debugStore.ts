/**
 * Breakpoints and debugger commands.
 *
 * Breakpoints are a local editing aid: they are kept per macro in localStorage
 * instead of the macro document, so they never show up in exports, undo
 * history or autosaves.
 */
import { create } from 'zustand';
import { listScripts } from '@core/project';
import type { DebugCommand, HotkeyEvent, RunMode, RunSource } from '@shared/api';
import { toast, toastError, useAppStore } from './appStore';
import { useEditorStore } from './editorStore';
import { useRecordStore } from './recordStore';
import { useRunStore } from './runStore';

const STORAGE_KEY = 'mm.breakpoints';
const NONE: string[] = [];

function loadStored(): Record<string, string[]> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, string[]> = {};
    for (const [id, list] of Object.entries(raw)) {
      if (Array.isArray(list)) out[id] = list.filter((x): x is string => typeof x === 'string');
    }
    return out;
  } catch {
    return {};
  }
}

interface DebugState {
  byMacro: Record<string, string[]>;
  /** Keeps breakpoints in place but ignores them (until the app restarts). */
  muted: boolean;
  toggle: (nodeIds: string[]) => void;
  clear: () => void;
  setMuted: (muted: boolean) => void;
}

export const useDebugStore = create<DebugState>((set, get) => {
  const store = (macroId: string, ids: string[]): void => {
    const known = new Set(useAppStore.getState().macros.map((m) => m.id));
    const byMacro: Record<string, string[]> = {};
    for (const [id, list] of Object.entries(get().byMacro)) if (id !== macroId && known.has(id)) byMacro[id] = list;
    if (ids.length > 0) byMacro[macroId] = ids;
    set({ byMacro });
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(byMacro));
    } catch {
      /* breakpoints then only last for this session */
    }
    syncActiveRun();
  };

  return {
    byMacro: loadStored(),
    muted: false,

    toggle(nodeIds) {
      const macro = useEditorStore.getState().doc;
      if (!macro || nodeIds.length === 0) return;
      // Forget breakpoints whose step was deleted.
      const valid = new Set(listScripts(macro).flatMap((s) => s.body.actions.map((a) => a.id)));
      const current = (get().byMacro[macro.id] ?? NONE).filter((id) => valid.has(id));
      const allSet = nodeIds.every((id) => current.includes(id));
      store(macro.id, allSet ? current.filter((id) => !nodeIds.includes(id)) : [...new Set([...current, ...nodeIds])]);
    },

    clear() {
      const macro = useEditorStore.getState().macro;
      if (macro) store(macro.id, []);
    },

    setMuted(muted) {
      set({ muted });
      syncActiveRun();
    }
  };
});

/** Breakpoints of a macro, stable reference when there are none. */
export function useBreakpoints(macroId: string | undefined): string[] {
  return useDebugStore((s) => (macroId ? (s.byMacro[macroId] ?? NONE) : NONE));
}

function effectiveBreakpoints(macroId: string): string[] {
  const s = useDebugStore.getState();
  return s.muted ? [] : (s.byMacro[macroId] ?? NONE);
}

/** Breakpoint edits apply to a run that is already in progress. */
function syncActiveRun(): void {
  const info = useRunStore.getState().info;
  if (!info || info.source === 'home') return;
  void window.monomacro.run.setBreakpoints(effectiveBreakpoints(info.macroId)).catch((err) => toastError('Could not update breakpoints', err));
}

/** Runs the macro that is open in the editor with its breakpoints. */
export function startEditorRun(mode: RunMode, opts: { pauseAtStart?: boolean; source?: RunSource } = {}): void {
  const macro = useEditorStore.getState().doc;
  if (!macro) return;
  void useRunStore.getState().startRun({
    macroId: macro.id,
    macro,
    mode,
    source: opts.source ?? 'editor',
    debug: { breakpoints: effectiveBreakpoints(macro.id), pauseAtStart: opts.pauseAtStart }
  });
}

export function sendDebugCommand(command: DebugCommand): void {
  void useRunStore.getState().debugCommand(command);
}

/** Handles F7 / F10 / Shift+F10, both as global hotkeys and as in-window shortcuts. */
export function handleDebugHotkey(action: HotkeyEvent['action'], inWindow: boolean): void {
  const run = useRunStore.getState();
  if (run.info) {
    if (action === 'pause') sendDebugCommand({ type: run.paused ? 'continue' : 'pause' });
    else if (action === 'step' || action === 'step-over') {
      if (run.paused) sendDebugCommand({ type: action });
      else if (!run.stepping) sendDebugCommand({ type: 'pause' });
    }
    return;
  }
  // No run: F10 starts a safe dry run that waits before the first step. Ignore
  // presses right after a run ended so stepping past the last step does not restart it.
  if (!inWindow || action === 'pause' || run.starting || Date.now() - run.finishedAt < 700) return;
  if (useRecordStore.getState().state.active) {
    toast('warn', 'Recording is active', 'Stop the recording before debugging the macro.');
    return;
  }
  startEditorRun('dry', { pauseAtStart: true });
}
