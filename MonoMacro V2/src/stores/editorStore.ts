/**
 * State of the macro editor: the live macro document, undo/redo history,
 * selection, view mode and autosave/persistence.
 *
 * `doc` is the complete macro. `macro` is the same document focused on the
 * script being edited (its `actions`, `connections`, `groups` and `view` are
 * those of the active script), so both editors work on any script.
 *
 * Every structural or parameter change goes through `mutate`, which replaces
 * the macro immutably, keeps undo history and marks the document dirty.
 * Simple and Advanced editors therefore always edit the exact same data.
 */
import { create } from 'zustand';
import { hasAction, registerBuiltinActions } from '@core/actions';
import { computeAutoLayout } from '@core/layout';
import {
  ENTRY_SLOT,
  flatOrder,
  parseFlow,
  type SlotRef
} from '@core/flow';
import {
  addUnlinkedAction,
  appendToEntry,
  copyBlocks,
  createAction,
  duplicateNodes,
  groupActions,
  insertNewAction,
  moveNode,
  pasteBlocks,
  removeNodes,
  setActionPositions,
  setView,
  shiftNode,
  updateAction,
  updateGroup,
  ungroup,
  type InsertTarget,
  type StepClip
} from '@core/ops';
import {
  addScript,
  callTarget,
  commitScript,
  createStep,
  deleteScript,
  duplicateScript,
  focusScript,
  getScript,
  isCall,
  recursionPath,
  scriptOfNode,
  setEntryScript
} from '@core/project';
import type { RecordedStep } from '@shared/engine';
import { getDef } from '@core/flow';
import type { ActionInstance, AdvancedView, Macro, Params, Vec2 } from '@core/types';
import { errorMessage, toast, toastError, useAppStore } from './appStore';

registerBuiltinActions();

const api = window.monomacro;
const HISTORY_LIMIT = 80;

export type EditorMode = 'simple' | 'advanced';
export type InspectorPanel = 'macro' | 'script' | `asset:${string}`;
export type SaveStatus = 'idle' | 'saved' | 'dirty' | 'saving' | 'error';

export interface MutateOptions {
  /** Push the previous macro onto the undo stack (default true). */
  history?: boolean;
}

/** An undo step: the document and the script the edit was made in. */
interface HistoryEntry {
  doc: Macro;
  scriptId: string;
}

function contentKey(macro: Macro): string {
  // The content of an asset never changes, so its size is enough.
  return JSON.stringify({ ...macro, updatedAt: '', assets: macro.assets.map((a) => ({ ...a, data: '' })) });
}

/** `doc`, `scriptId` and the matching focused `macro`. Falls back to the main script. */
function focus(doc: Macro, scriptId: string): { doc: Macro; scriptId: string; macro: Macro } {
  const id = getScript(doc, scriptId) ? scriptId : doc.entry.id;
  return { doc, scriptId: id, macro: focusScript(doc, id) };
}

const NO_SCRIPT = { doc: null, macro: null, scriptId: '', panel: 'macro' as InspectorPanel };

function withActionPos(macro: Macro, id: string, pos: Vec2): Macro {
  return { ...macro, actions: macro.actions.map((a) => (a.id === id ? { ...a, pos: { x: Math.round(pos.x), y: Math.round(pos.y) } } : a)) };
}

interface EditorState {
  /** The complete macro. */
  doc: Macro | null;
  /** `doc` focused on the active script. */
  macro: Macro | null;
  /** Script open in the editors. */
  scriptId: string;
  /** What the inspector shows while no step is selected. */
  panel: InspectorPanel;
  saved: Macro | null;
  loading: boolean;
  loadError: string | null;
  mode: EditorMode;
  selectedIds: string[];
  selectedGroupId: string | null;
  addTarget: SlotRef;
  undoStack: HistoryEntry[];
  redoStack: HistoryEntry[];
  dirty: boolean;
  saveStatus: SaveStatus;
  lastSavedAt: number | null;
  saveError: string | null;
  /** Ids of freshly added actions (for the flash animation). */
  flash: Record<string, number>;
  /** Snapshot taken at the start of a gesture (drag, text field edit). */
  gestureBase: HistoryEntry | null;

  load: (id: string) => Promise<void>;
  unload: () => void;
  leaveEditor: () => Promise<boolean>;
  setMode: (mode: EditorMode) => void;
  /** Edits the active script (and macro-level fields). */
  mutate: (fn: (macro: Macro) => Macro, opts?: MutateOptions) => void;
  /** Edits the complete document, e.g. to add or remove scripts. */
  mutateDoc: (fn: (doc: Macro) => Macro, opts?: MutateOptions) => void;
  openScript: (id: string, panel?: InspectorPanel) => void;
  /** Opens the script that contains a step. False when the step does not exist. */
  openScriptOf: (nodeId: string) => boolean;
  showPanel: (panel: InspectorPanel) => void;
  /** `owner`: the script a custom operation goes to. */
  createScript: (kind: 'script' | 'operation', name: string, owner?: string) => void;
  copyScript: (id: string) => void;
  removeScript: (id: string) => void;
  makeEntry: (id: string) => void;
  beginGesture: () => void;
  endGesture: () => void;
  undo: () => void;
  redo: () => void;

  setSelection: (ids: string[]) => void;
  toggleSelect: (id: string) => void;
  clearSelection: () => void;
  selectGroup: (groupId: string | null) => void;
  setAddTarget: (slot: SlotRef) => void;

  addAction: (type: string, target?: InsertTarget, pos?: Vec2) => string | null;
  addUnlinked: (type: string, pos: Vec2) => string | null;
  addRecordedSteps: (steps: RecordedStep[]) => void;
  duplicateSelection: (ids?: string[]) => void;
  /** Copies the selected steps; returns how many (nested steps included). */
  copySelection: () => number;
  /** Pastes copied steps after the selection, or into the library target. Returns how many. */
  pasteSteps: () => number;
  selectAll: () => void;
  /** Moves the selected step up / down within its chain. */
  shiftSelected: (delta: -1 | 1) => void;
  deleteNodes: (ids: string[]) => void;
  moveNodeTo: (nodeId: string, target: InsertTarget) => void;
  updateView: (patch: Partial<AdvancedView>) => void;
  setParam: (id: string, key: string, value: unknown) => void;
  setActionFields: (id: string, patch: Partial<ActionInstance>) => void;
  groupSelection: (ids?: string[]) => void;
  ungroupSelected: () => void;
  patchGroup: (groupId: string, patch: { title?: string; color?: string; collapsedSimple?: boolean; collapsedAdvanced?: boolean }) => void;

  saveNow: () => Promise<boolean>;
  syncStatsFromServer: () => Promise<void>;
  pulseFlash: (ids: string[], ms?: number) => void;
}

let loadToken = 0;
let savingPromise: Promise<boolean> | null = null;
let saveAgainRequested = false;
/** Copied steps; kept across macros so steps can be pasted into another one. */
let clip: StepClip | null = null;

export const useEditorStore = create<EditorState>((set, get) => {
  const pruneState = (next: Macro, state: EditorState): Partial<EditorState> => {
    const actionIds = new Set(next.actions.map((a) => a.id));
    const groupIds = new Set(next.groups.map((g) => g.id));
    const selectedIds = state.selectedIds.filter((id) => actionIds.has(id));
    const selectedGroupId = state.selectedGroupId && groupIds.has(state.selectedGroupId) ? state.selectedGroupId : null;
    let addTarget = state.addTarget;
    if (addTarget.parentId !== null && !actionIds.has(addTarget.parentId)) addTarget = ENTRY_SLOT;
    if (addTarget.parentId !== null) {
      const parent = next.actions.find((a) => a.id === addTarget.parentId);
      if (!parent || !getDef(parent.type).outputs.some((o) => o.id === addTarget.port && o.nested)) addTarget = ENTRY_SLOT;
    }
    const flash: Record<string, number> = {};
    for (const [id, t] of Object.entries(state.flash)) if (actionIds.has(id)) flash[id] = t;
    return { selectedIds, selectedGroupId, addTarget, flash };
  };

  const setDirtyFrom = (doc: Macro, scriptId: string, saved: Macro | null): Partial<EditorState> => {
    const dirty = !saved || contentKey(doc) !== contentKey(saved);
    return { ...focus(doc, scriptId), dirty, saveStatus: dirty ? 'dirty' : 'saved' };
  };

  /** Creates a step for a library entry; explains why when that is not possible. */
  const buildStep = (spec: string): ActionInstance | null => {
    const { doc, scriptId } = get();
    const action = createStep(spec);
    if (!doc || !hasAction(action.type)) {
      toast('error', 'Unknown action', `The action type "${action.type}" is not installed.`);
      return null;
    }
    const path = isCall(action) ? recursionPath(doc, scriptId, callTarget(action)) : null;
    if (path) {
      toast('warn', 'This would never end', `Recursive call: ${path.join(' → ')}.`);
      return null;
    }
    return action;
  };

  /** Moves one step through the history, back to the script where the edit was made. */
  const travel = (from: 'undoStack' | 'redoStack', to: 'undoStack' | 'redoStack'): void => {
    const state = get();
    const entry = state[from][state[from].length - 1];
    if (!state.doc || !entry) return;
    const next = focus(entry.doc, entry.scriptId);
    set({
      ...setDirtyFrom(next.doc, next.scriptId, state.saved),
      [from]: state[from].slice(0, -1),
      [to]: [...state[to], { doc: state.doc, scriptId: entry.scriptId }],
      gestureBase: null,
      ...pruneState(next.macro, state)
    });
  };

  return {
    ...NO_SCRIPT,
    saved: null,
    loading: false,
    loadError: null,
    mode: 'simple',
    selectedIds: [],
    selectedGroupId: null,
    addTarget: ENTRY_SLOT,
    undoStack: [],
    redoStack: [],
    dirty: false,
    saveStatus: 'idle',
    lastSavedAt: null,
    saveError: null,
    flash: {},
    gestureBase: null,

    async load(id) {
      const token = ++loadToken;
      set({
        loading: true,
        loadError: null,
        ...NO_SCRIPT,
        saved: null,
        selectedIds: [],
        selectedGroupId: null,
        addTarget: ENTRY_SLOT,
        undoStack: [],
        redoStack: [],
        dirty: false,
        saveStatus: 'idle',
        saveError: null,
        lastSavedAt: null,
        flash: {},
        gestureBase: null
      });
      try {
        const stored = await api.macros.get(id);
        if (token !== loadToken) return;
        if (!stored) {
          set({ loading: false, loadError: 'This macro could not be found. It may have been deleted or moved.' });
          return;
        }
        const draft = useAppStore.getState().takePendingRestore(id);
        const macro = draft ? { ...draft, id: stored.id } : stored;
        const dirty = !!draft && contentKey(macro) !== contentKey(stored);
        set({
          loading: false,
          loadError: null,
          ...focus(macro, macro.entry.id),
          saved: stored,
          dirty,
          saveStatus: dirty ? 'dirty' : 'saved',
          lastSavedAt: Date.now()
        });
        if (draft) {
          toast('info', 'Draft restored', 'Review the recovered changes — they will be saved automatically.');
        }
      } catch (err) {
        if (token !== loadToken) return;
        set({ loading: false, loadError: errorMessage(err) });
      }
    },

    unload() {
      loadToken += 1;
      // Persisted view mode preference is kept; document state is cleared.
      set({
        ...NO_SCRIPT,
        saved: null,
        loading: false,
        loadError: null,
        selectedIds: [],
        selectedGroupId: null,
        addTarget: ENTRY_SLOT,
        undoStack: [],
        redoStack: [],
        dirty: false,
        saveStatus: 'idle',
        lastSavedAt: null,
        saveError: null,
        flash: {},
        gestureBase: null
      });
    },

    async leaveEditor() {
      const ok = await get().saveNow();
      if (!ok) {
        toast('error', 'Could not save your changes', get().saveError ?? 'Check that the data folder is writable and try again.');
        return false;
      }
      get().unload();
      useAppStore.getState().goHome();
      return true;
    },

    setMode(mode) {
      set({ mode });
    },

    mutate(fn, opts) {
      const { macro, scriptId } = get();
      if (!macro) return;
      get().mutateDoc((doc) => {
        const next = fn(macro);
        return next === macro ? doc : commitScript(doc, scriptId, next);
      }, opts);
    },

    mutateDoc(fn, opts = {}) {
      const state = get();
      const cur = state.doc;
      if (!cur) return;
      let next: Macro;
      try {
        next = fn(cur);
      } catch (err) {
        toastError('Edit failed', err);
        return;
      }
      if (!next || next === cur) return;
      const history = opts.history !== false;
      let undoStack = state.undoStack;
      let redoStack = state.redoStack;
      let gestureBase = state.gestureBase;
      if (history) {
        undoStack = [...state.undoStack.slice(-(HISTORY_LIMIT - 1)), { doc: cur, scriptId: state.scriptId }];
        redoStack = [];
        gestureBase = null;
      }
      const pruned = pruneState(focus(next, state.scriptId).macro, state);
      set({ ...setDirtyFrom(next, state.scriptId, state.saved), undoStack, redoStack, gestureBase, ...pruned });
    },

    beginGesture() {
      const state = get();
      if (state.gestureBase || !state.doc) return;
      set({ gestureBase: { doc: state.doc, scriptId: state.scriptId } });
    },

    openScript(id, panel = 'script') {
      const state = get();
      if (!state.doc || !getScript(state.doc, id)) return;
      if (id === state.scriptId) {
        set({ panel, selectedIds: [], selectedGroupId: null });
        return;
      }
      get().endGesture();
      set({ ...focus(state.doc, id), panel, selectedIds: [], selectedGroupId: null, addTarget: ENTRY_SLOT });
    },

    openScriptOf(nodeId) {
      const { doc, scriptId, openScript, panel } = get();
      const owner = doc && scriptOfNode(doc, nodeId);
      if (!owner) return false;
      if (owner.info.id !== scriptId) openScript(owner.info.id, panel);
      return true;
    },

    showPanel(panel) {
      set({ panel, selectedIds: [], selectedGroupId: null });
    },

    createScript(kind, name, owner) {
      let id = '';
      get().mutateDoc((doc) => {
        const res = addScript(doc, kind, name, owner);
        id = res.id;
        return res.macro;
      });
      get().openScript(id);
    },

    copyScript(id) {
      let copyId = id;
      get().mutateDoc((doc) => {
        const res = duplicateScript(doc, id);
        copyId = res.id;
        return res.macro;
      });
      get().openScript(copyId);
    },

    removeScript(id) {
      get().mutateDoc((doc) => deleteScript(doc, id));
    },

    makeEntry(id) {
      get().mutateDoc((doc) => setEntryScript(doc, id));
    },

    endGesture() {
      const state = get();
      const base = state.gestureBase;
      if (!base) return;
      const cur = state.doc;
      if (!cur || contentKey(base.doc) === contentKey(cur)) {
        set({ gestureBase: null });
        return;
      }
      set({
        gestureBase: null,
        undoStack: [...state.undoStack.slice(-(HISTORY_LIMIT - 1)), base],
        redoStack: []
      });
    },

    undo() {
      travel('undoStack', 'redoStack');
    },

    redo() {
      travel('redoStack', 'undoStack');
    },

    setSelection(ids) {
      const seen = new Set<string>();
      const clean = ids.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
      set({ selectedIds: clean, selectedGroupId: clean.length > 0 ? null : get().selectedGroupId });
    },

    toggleSelect(id) {
      const cur = get().selectedIds;
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      set({ selectedIds: next, selectedGroupId: null });
    },

    clearSelection() {
      set({ selectedIds: [], selectedGroupId: null });
    },

    selectGroup(groupId) {
      set({ selectedGroupId: groupId, selectedIds: [] });
    },

    setAddTarget(slot) {
      set({ addTarget: slot });
    },

    addAction(type, target, pos) {
      const state = get();
      if (!state.macro) return null;
      const action = buildStep(type);
      if (!action) return null;
      if (pos) action.pos = { x: Math.round(pos.x), y: Math.round(pos.y) };
      const insertAt: InsertTarget = target ?? { kind: 'slot', slot: state.addTarget, index: Number.MAX_SAFE_INTEGER };
      get().mutate((macro) => {
        const { macro: inserted } = insertNewAction(macro, insertAt, action);
        if (inserted === macro) {
          // Target slot vanished — fall back to the end of the entry chain.
          const fallback = appendToEntry(macro, action);
          if (fallback.macro === macro) return macro;
          const layout = computeAutoLayout(fallback.macro);
          return withActionPos(fallback.macro, action.id, pos ?? layout[action.id] ?? { x: 80, y: 80 });
        }
        const layout = computeAutoLayout(inserted);
        return withActionPos(inserted, action.id, pos ?? layout[action.id] ?? { x: 80, y: 80 });
      });
      const exists = get().macro?.actions.some((a) => a.id === action.id);
      if (!exists) return null;
      set({ selectedIds: [action.id], selectedGroupId: null });
      get().pulseFlash([action.id], 2200);
      return action.id;
    },

    addUnlinked(type, pos) {
      const action = buildStep(type);
      if (!action) return null;
      action.pos = { x: Math.round(pos.x), y: Math.round(pos.y) };
      get().mutate((macro) => addUnlinkedAction(macro, action));
      set({ selectedIds: [action.id], selectedGroupId: null });
      get().pulseFlash([action.id], 2200);
      return action.id;
    },

    addRecordedSteps(steps) {
      const state = get();
      if (!state.macro || steps.length === 0) return;
      const created: ActionInstance[] = [];
      for (const step of steps) {
        if (!hasAction(step.type)) continue;
        const def = getDef(step.type);
        const params: Params = { ...def.defaults(), ...step.params };
        created.push(createAction(step.type, { params }));
      }
      if (created.length === 0) return;
      get().mutate((macro) => {
        let next = macro;
        const ids: string[] = [];
        for (const action of created) {
          const res = appendToEntry(next, action);
          next = res.macro;
          ids.push(action.id);
        }
        const layout = computeAutoLayout(next);
        const positions: Record<string, Vec2> = {};
        for (const id of ids) if (layout[id]) positions[id] = layout[id];
        return setActionPositions(next, positions);
      });
      get().pulseFlash(created.map((a) => a.id), 2600);
    },

    duplicateSelection(ids) {
      const state = get();
      if (!state.macro) return;
      const list = ids ?? state.selectedIds;
      if (list.length === 0) return;
      let newIds: string[] = [];
      get().mutate((macro) => {
        const res = state.mode === 'advanced' ? duplicateNodes(macro, list, undefined, { x: 36, y: 36 }) : duplicateNodes(macro, list);
        if (res.newIds.length === 0) return macro;
        newIds = res.newIds;
        if (state.mode === 'advanced') return res.macro;
        // Simple mode: park the copies where the timeline says they belong.
        const layout = computeAutoLayout(res.macro);
        const positions: Record<string, Vec2> = {};
        for (const id of res.newIds) if (layout[id]) positions[id] = layout[id];
        return setActionPositions(res.macro, positions);
      });
      if (newIds.length > 0) {
        set({ selectedIds: newIds, selectedGroupId: null });
        get().pulseFlash(newIds);
      }
    },

    copySelection() {
      const state = get();
      if (!state.macro || state.selectedIds.length === 0) return 0;
      clip = copyBlocks(state.macro, state.selectedIds);
      return clip.actions.length;
    },

    pasteSteps() {
      const state = get();
      const source = clip;
      if (!state.macro || !source || source.blocks.length === 0) return 0;
      const last = flatOrder(parseFlow(state.macro)).filter((id) => state.selectedIds.includes(id)).pop();
      const target: InsertTarget = last ? { kind: 'after', nodeId: last } : { kind: 'slot', slot: state.addTarget, index: Number.MAX_SAFE_INTEGER };
      let newIds: string[] = [];
      get().mutate((macro) => {
        const res = pasteBlocks(macro, source, target, { x: 36, y: 36 });
        newIds = res.newIds;
        if (newIds.length === 0 || state.mode === 'advanced') return res.macro;
        const layout = computeAutoLayout(res.macro);
        const positions: Record<string, Vec2> = {};
        for (const id of res.allIds) if (layout[id]) positions[id] = layout[id];
        return setActionPositions(res.macro, positions);
      });
      if (newIds.length === 0) return 0;
      set({ selectedIds: newIds, selectedGroupId: null });
      get().pulseFlash(newIds);
      return source.actions.length;
    },

    selectAll() {
      const macro = get().macro;
      if (macro) get().setSelection(macro.actions.map((a) => a.id));
    },

    shiftSelected(delta) {
      const { macro, selectedIds } = get();
      if (!macro || selectedIds.length !== 1) return;
      get().mutate((m) => shiftNode(m, selectedIds[0], delta));
    },

    deleteNodes(ids) {
      if (ids.length === 0) return;
      const removed = new Set(ids);
      get().mutate((macro) => removeNodes(macro, ids));
      set((state) => ({ selectedIds: state.selectedIds.filter((id) => !removed.has(id) && state.macro?.actions.some((a) => a.id === id)) }));
    },

    moveNodeTo(nodeId, target) {
      get().mutate((macro) => moveNode(macro, nodeId, target));
      if (get().macro?.actions.some((a) => a.id === nodeId)) set({ selectedIds: [nodeId], selectedGroupId: null });
    },

    updateView(patch) {
      get().mutate((macro) => setView(macro, patch), { history: false });
    },

    setParam(id, key, value) {
      get().mutate((macro) => ({
        ...macro,
        actions: macro.actions.map((a) => (a.id === id ? { ...a, params: { ...a.params, [key]: value } } : a))
      }));
    },

    setActionFields(id, patch) {
      get().mutate((macro) => updateAction(macro, id, patch));
    },

    groupSelection(ids) {
      const state = get();
      const list = ids ?? state.selectedIds;
      if (!state.macro || list.length === 0) return;
      const res = groupActions(state.macro, list);
      if (res.macro === state.macro) return;
      get().mutate(() => res.macro);
      if (res.groupId) {
        // Keep the steps in the group selected via the group id so the
        // inspector switches to group settings.
        set({ selectedGroupId: res.groupId, selectedIds: [] });
      }
    },

    ungroupSelected() {
      const state = get();
      if (!state.macro || !state.selectedGroupId) return;
      const gid = state.selectedGroupId;
      get().mutate((macro) => ungroup(macro, gid));
      set({ selectedGroupId: null });
    },

    patchGroup(groupId, patch) {
      get().mutate((macro) => updateGroup(macro, groupId, patch));
    },

    async saveNow() {
      if (savingPromise) {
        saveAgainRequested = true;
        return savingPromise;
      }
      savingPromise = (async (): Promise<boolean> => {
        let ok = true;
        do {
          saveAgainRequested = false;
          const state = get();
          const macro = state.doc;
          if (!macro || !state.dirty) break;
          set({ saveStatus: 'saving', saveError: null });
          try {
            const saved = await api.macros.save(macro);
            const cur = get();
            if (!cur.doc || cur.doc.id !== saved.id) {
              // The editor moved on to another macro while saving; keep the result in the library.
              useAppStore.getState().upsertMacro(saved);
              break;
            }
            const same = contentKey(cur.doc) === contentKey(saved);
            const nextMacro: Macro = same ? saved : { ...cur.doc, stats: saved.stats, updatedAt: saved.updatedAt };
            set({
              saved,
              ...focus(nextMacro, cur.scriptId),
              dirty: !same,
              saveStatus: same ? 'saved' : 'dirty',
              saveError: null,
              lastSavedAt: Date.now()
            });
            if (same) {
              useAppStore.getState().upsertMacro(saved);
              useAppStore.getState().clearRecoveryIfFor(saved.id);
              void api.recovery.clear().catch(() => undefined);
            } else {
              saveAgainRequested = true;
            }
          } catch (err) {
            ok = false;
            set({ saveStatus: 'error', saveError: errorMessage(err) });
            break;
          }
        } while (saveAgainRequested);
        return ok;
      })();
      try {
        return await savingPromise;
      } finally {
        savingPromise = null;
      }
    },

    async syncStatsFromServer() {
      const state = get();
      const macro = state.doc;
      if (!macro) return;
      try {
        const fresh = await api.macros.get(macro.id);
        const cur = get();
        if (!fresh || !cur.doc || !cur.saved || cur.doc.id !== macro.id) return;
        const stats = fresh.stats;
        const nextMacro: Macro = { ...cur.doc, stats, updatedAt: fresh.updatedAt };
        const nextSaved: Macro = { ...cur.saved, stats, updatedAt: fresh.updatedAt };
        const dirty = contentKey(nextMacro) !== contentKey(nextSaved);
        set({ ...focus(nextMacro, cur.scriptId), saved: nextSaved, dirty, saveStatus: dirty ? (cur.saveStatus === 'saved' ? 'dirty' : cur.saveStatus) : 'saved' });
        useAppStore.getState().upsertMacro(fresh);
      } catch {
        /* stats sync is best effort */
      }
    },

    pulseFlash(ids, ms = 2200) {
      if (ids.length === 0) return;
      const stamp = Date.now();
      set((state) => {
        const flash = { ...state.flash };
        for (const id of ids) flash[id] = stamp;
        return { flash };
      });
      window.setTimeout(() => {
        set((state) => {
          const flash = { ...state.flash };
          let changed = false;
          for (const id of ids) {
            if (flash[id] === stamp) {
              delete flash[id];
              changed = true;
            }
          }
          return changed ? { flash } : {};
        });
      }, ms);
    }
  };
});
