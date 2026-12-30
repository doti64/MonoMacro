/**
 * Editor screen: loads a macro, keeps it autosaved + backed up for crash
 * recovery, wires keyboard shortcuts and lays out the library, the active
 * editor (Simple timeline or Advanced canvas), the inspector and the run log.
 */
import { useEffect } from 'react';
import { AlertTriangle, ArrowLeft, LoaderCircle, RefreshCw } from 'lucide-react';
import type { RunStreamEvent } from '@shared/api';
import { toast, useAppStore } from '../stores/appStore';
import { handleDebugHotkey, useDebugStore } from '../stores/debugStore';
import { useEditorStore } from '../stores/editorStore';
import { requestDeleteNodes, saveWithFeedback } from '../stores/editorActions';
import { useRecordStore } from '../stores/recordStore';
import { useRunStore } from '../stores/runStore';
import { isEditableTarget } from '../utils/format';
import { AdvancedEditor } from '../components/editor/AdvancedEditor';
import { DebugBar } from '../components/editor/DebugBar';
import { EditorHeader } from '../components/editor/EditorHeader';
import { Inspector } from '../components/editor/Inspector';
import { Library } from '../components/editor/Library';
import { RunLog } from '../components/editor/RunLog';
import { SimpleEditor } from '../components/editor/SimpleEditor';
import { ScriptBar } from '../components/editor/ScriptBar';
import { ENTRY_SLOT } from '@core/flow';
import { listScripts } from '@core/project';

const AUTOSAVE_MS = 650;
const RECOVERY_MS = 280;

export function EditorScreen({ macroId }: { macroId: string }) {
  const loading = useEditorStore((s) => s.loading);
  const loadError = useEditorStore((s) => s.loadError);
  const macro = useEditorStore((s) => s.macro);
  const dirty = useEditorStore((s) => s.dirty);
  const mode = useEditorStore((s) => s.mode);
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);

  /* ---- Load on open / when the target macro changes ---- */
  useEffect(() => {
    void useEditorStore.getState().load(macroId);
  }, [macroId]);

  useEffect(() => {
    return () => {
      // Leaving the editor entirely: persist any pending edit and clear the document.
      const st = useEditorStore.getState();
      if (st.dirty) void st.saveNow();
      st.unload();
    };
  }, []);

  /* ---- Autosave (debounced) ---- */
  useEffect(() => {
    if (!dirty || !doc) return;
    const t = window.setTimeout(() => {
      const st = useEditorStore.getState();
      if (st.dirty && st.doc?.id === doc.id) void st.saveNow();
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(t);
  }, [dirty, doc]);

  /* ---- Recovery draft (debounced) ---- */
  useEffect(() => {
    if (!dirty || !doc) return;
    const t = window.setTimeout(() => {
      const st = useEditorStore.getState();
      if (st.dirty && st.doc?.id === doc.id) void window.monomacro.recovery.write(doc).catch(() => undefined);
    }, RECOVERY_MS);
    return () => window.clearTimeout(t);
  }, [dirty, doc]);

  /* ---- Keyboard shortcuts ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const app = useAppStore.getState();
      if (app.confirm || app.prompt || app.settingsOpen || app.helpOpen) return;
      const st = useEditorStore.getState();
      if (!st.macro) return;

      // Debugger keys also work from text fields. While a run needs them they are
      // global hotkeys, in which case Windows does not deliver them here.
      if (e.key === 'F7' || e.key === 'F10') {
        // The key capture field of keyboard steps records these keys itself.
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        if (!e.repeat) handleDebugHotkey(e.key === 'F7' ? 'pause' : e.shiftKey ? 'step-over' : 'step', true);
        return;
      }
      if (isEditableTarget(e.target)) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && key === 's') {
        e.preventDefault();
        saveWithFeedback();
        return;
      }
      if (mod && key === 'z') {
        if (e.shiftKey) st.redo();
        else st.undo();
        e.preventDefault();
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        st.redo();
        return;
      }
      if (mod && key === 'd') {
        e.preventDefault();
        if (st.selectedIds.length > 0) st.duplicateSelection();
        return;
      }
      if (mod && key === 'a') {
        e.preventDefault();
        st.selectAll();
        return;
      }
      if (mod && (key === 'c' || key === 'x')) {
        // Leave text selections (e.g. in the run log) to the browser.
        if (window.getSelection()?.toString()) return;
        const count = st.copySelection();
        if (count === 0) return;
        e.preventDefault();
        if (key === 'x') st.deleteNodes(st.selectedIds);
        toast('info', key === 'x' ? 'Steps cut' : 'Steps copied', `${count} step${count === 1 ? '' : 's'} — paste with Ctrl+V, also into another macro.`);
        return;
      }
      if (mod && key === 'v') {
        if (st.pasteSteps() > 0) e.preventDefault();
        return;
      }
      if (mod && (key === 'pageup' || key === 'pagedown') && st.doc) {
        e.preventDefault();
        const ids = listScripts(st.doc).map((s) => s.info.id);
        const next = ids.indexOf(st.scriptId) + (key === 'pageup' ? -1 : 1);
        st.openScript(ids[(next + ids.length) % ids.length], st.panel);
        return;
      }
      if (e.altKey && !mod && (key === 'arrowup' || key === 'arrowdown')) {
        e.preventDefault();
        st.shiftSelected(key === 'arrowup' ? -1 : 1);
        return;
      }
      if (mod || e.altKey) return;

      if (key === 'b') {
        e.preventDefault();
        useDebugStore.getState().toggle(st.selectedIds);
        return;
      }

      if (key === 'delete' || key === 'backspace') {
        if (st.selectedIds.length > 0) {
          e.preventDefault();
          requestDeleteNodes(st.selectedIds);
        }
        return;
      }
      if (key === 'escape') {
        if (st.selectedIds.length > 0 || st.selectedGroupId) st.clearSelection();
        if (st.addTarget.parentId !== null) st.setAddTarget(ENTRY_SLOT);
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ---- Reload ---- */
  const retry = (): void => {
    void useEditorStore.getState().load(macroId);
  };

  const backToLibrary = async (): Promise<void> => {
    const st = useEditorStore.getState();
    if (st.macro && st.dirty) await st.saveNow().catch(() => false);
    st.unload();
    useAppStore.getState().goHome();
  };

  if (loading || (!macro && !loadError)) {
    return (
      <div className="editor-screen editor-screen-state">
        <EditorHeader />
        <div className="editor-state">
          <LoaderCircle size={26} className="spin" />
          <h2>Opening macro…</h2>
          <p>Loading the document from disk.</p>
        </div>
      </div>
    );
  }

  if (loadError || !macro) {
    return (
      <div className="editor-screen editor-screen-state">
        <EditorHeader />
        <div className="editor-state editor-state-error">
          <span className="editor-state-icon">
            <AlertTriangle size={24} />
          </span>
          <h2>Could not open this macro</h2>
          <p>{loadError ?? 'The macro could not be loaded.'}</p>
          <div className="editor-state-actions">
            <button className="btn btn-primary" onClick={retry}>
              <RefreshCw size={14} />
              Try again
            </button>
            <button className="btn" onClick={() => void backToLibrary()}>
              <ArrowLeft size={14} />
              Back to library
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="editor-screen">
      <EditorHeader />
      <div className="editor-main">
        <Library />
        <div className="editor-stage">
          <ScriptBar />
          <div className="editor-workspace">
            {mode === 'simple' ? <SimpleEditor key={scriptId} /> : <AdvancedEditor key={scriptId} />}
          </div>
          <DebugBar />
          <RunLog />
        </div>
        <Inspector />
      </div>
    </div>
  );
}

/** Subscribes the run + record stores to the main-process streams once. */
export function useStreamSubscriptions(): void {
  const handleRun = useRunStore((s) => s.handleEvent);
  const handleRecord = useRecordStore((s) => s.handleEvent);

  useEffect(() => {
    const offRun = window.monomacro.run.onEvent((ev: RunStreamEvent) => handleRun(ev));
    const offRec = window.monomacro.record.onEvent((ev) => handleRecord(ev));
    return () => {
      offRun();
      offRec();
    };
  }, [handleRun, handleRecord]);
}
