/**
 * Editor screen: loads a macro, keeps it autosaved + backed up for crash
 * recovery, wires keyboard shortcuts and lays out the library, the active
 * editor (Simple timeline or Advanced canvas), the inspector and the run log.
 */
import { useEffect } from 'react';
import { AlertTriangle, ArrowLeft, LoaderCircle, RefreshCw } from 'lucide-react';
import type { RunStreamEvent } from '@shared/api';
import { useAppStore } from '../stores/appStore';
import { useEditorStore } from '../stores/editorStore';
import { requestDeleteNodes, saveWithFeedback } from '../stores/editorActions';
import { useRecordStore } from '../stores/recordStore';
import { useRunStore } from '../stores/runStore';
import { isEditableTarget } from '../utils/format';
import { AdvancedEditor } from '../components/editor/AdvancedEditor';
import { EditorHeader } from '../components/editor/EditorHeader';
import { Inspector } from '../components/editor/Inspector';
import { Library } from '../components/editor/Library';
import { RunLog } from '../components/editor/RunLog';
import { SimpleEditor } from '../components/editor/SimpleEditor';
import { ENTRY_SLOT } from '@core/flow';

const AUTOSAVE_MS = 650;
const RECOVERY_MS = 280;

export function EditorScreen({ macroId }: { macroId: string }) {
  const loading = useEditorStore((s) => s.loading);
  const loadError = useEditorStore((s) => s.loadError);
  const macro = useEditorStore((s) => s.macro);
  const dirty = useEditorStore((s) => s.dirty);
  const mode = useEditorStore((s) => s.mode);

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
    if (!dirty || !macro) return;
    const t = window.setTimeout(() => {
      const st = useEditorStore.getState();
      if (st.dirty && st.macro?.id === macro.id) void st.saveNow();
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(t);
  }, [dirty, macro]);

  /* ---- Recovery draft (debounced) ---- */
  useEffect(() => {
    if (!dirty || !macro) return;
    const t = window.setTimeout(() => {
      const st = useEditorStore.getState();
      if (st.dirty && st.macro?.id === macro.id) void window.monomacro.recovery.write(macro).catch(() => undefined);
    }, RECOVERY_MS);
    return () => window.clearTimeout(t);
  }, [dirty, macro]);

  /* ---- Keyboard shortcuts ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (isEditableTarget(e.target)) return;
      const app = useAppStore.getState();
      if (app.confirm || app.prompt || app.settingsOpen || app.helpOpen) return;
      const st = useEditorStore.getState();
      if (!st.macro) return;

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
      if (mod || e.altKey) return;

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
          <div className="editor-workspace">
            {mode === 'simple' ? <SimpleEditor /> : <AdvancedEditor />}
          </div>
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
