import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bug,
  Check,
  CircleDot,
  Copy,
  FileUp,
  FlaskConical,
  ListTree,
  LoaderCircle,
  MoreHorizontal,
  PanelBottom,
  Play,
  Radio,
  Redo2,
  Square,
  Trash2,
  TriangleAlert,
  Undo2,
  Workflow
} from 'lucide-react';
import { confirmAction, toast, useAppStore } from '../../stores/appStore';
import { startEditorRun } from '../../stores/debugStore';
import { useEditorStore } from '../../stores/editorStore';
import { useRecordStore } from '../../stores/recordStore';
import { useRunStore } from '../../stores/runStore';
import { cx, fullDate } from '../../utils/format';
import { MacroGlyph } from '../../utils/icons';
import { MenuButton } from '../common/MenuButton';

function SaveStatusButton() {
  const status = useEditorStore((s) => s.saveStatus);
  const dirty = useEditorStore((s) => s.dirty);
  const lastSavedAt = useEditorStore((s) => s.lastSavedAt);
  const saveError = useEditorStore((s) => s.saveError);
  const saveNow = useEditorStore((s) => s.saveNow);

  const effective = dirty && status === 'saved' ? 'dirty' : status;
  if (effective === 'idle') return null;

  const label =
    effective === 'saved' ? 'All changes saved' : effective === 'saving' ? 'Saving…' : effective === 'error' ? 'Save failed — retry' : 'Unsaved changes';

  return (
    <button
      type="button"
      className={cx('save-status', `save-${effective}`)}
      title={effective === 'error' ? `${saveError ?? 'Could not save.'} Click to retry.` : effective === 'saved' ? `Last saved ${lastSavedAt ? fullDate(new Date(lastSavedAt).toISOString()) : ''}` : 'Changes are saved automatically. Click to save now (Ctrl+S).'}
      onClick={() => {
        void saveNow().then((ok) => {
          if (ok) toast('success', 'Saved', 'All changes are on disk.');
          else toast('error', 'Could not save', useEditorStore.getState().saveError ?? 'Unknown error');
        });
      }}
    >
      {effective === 'saved' && <Check size={13} />}
      {effective === 'saving' && <LoaderCircle size={13} className="spin" />}
      {effective === 'dirty' && <CircleDot size={13} />}
      {effective === 'error' && <TriangleAlert size={13} />}
      <span>{label}</span>
    </button>
  );
}

export function EditorHeader() {
  const macro = useEditorStore((s) => s.macro);
  const mode = useEditorStore((s) => s.mode);
  const setMode = useEditorStore((s) => s.setMode);
  const mutate = useEditorStore((s) => s.mutate);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const canUndo = useEditorStore((s) => s.undoStack.length > 0);
  const canRedo = useEditorStore((s) => s.redoStack.length > 0);
  const leaveEditor = useEditorStore((s) => s.leaveEditor);
  const saveNow = useEditorStore((s) => s.saveNow);
  const unload = useEditorStore((s) => s.unload);

  const runInfo = useRunStore((s) => s.info);
  const runStarting = useRunStore((s) => s.starting);
  const paused = useRunStore((s) => s.paused);
  const stopRun = useRunStore((s) => s.stopRun);
  const panelOpen = useRunStore((s) => s.panelOpen);
  const setPanelOpen = useRunStore((s) => s.setPanelOpen);

  const recording = useRecordStore((s) => s.state.active);
  const recordStarting = useRecordStore((s) => s.starting);
  const startRecording = useRecordStore((s) => s.startRecording);
  const stopRecording = useRecordStore((s) => s.stopRecording);

  const exportMacros = useAppStore((s) => s.exportMacros);
  const duplicateMacro = useAppStore((s) => s.duplicateMacro);
  const deleteMacro = useAppStore((s) => s.deleteMacro);
  const setConfirm = useAppStore((s) => s.setConfirm);

  const [leaving, setLeaving] = useState(false);
  const [nameDraft, setNameDraft] = useState(macro?.name ?? '');

  useEffect(() => {
    setNameDraft(macro?.name ?? '');
  }, [macro?.id, macro?.name]);

  if (!macro) return null;

  const runningThis = runInfo?.macroId === macro.id;
  const anyRun = !!runInfo;

  const handleBack = async (): Promise<void> => {
    if (leaving) return;
    setLeaving(true);
    await leaveEditor();
    setLeaving(false);
  };

  const handleRecord = async (): Promise<void> => {
    if (recording) {
      await stopRecording();
      return;
    }
    if (anyRun) {
      toast('warn', 'A macro is running', 'Stop the run before you start recording.');
      return;
    }
    if (mode !== 'simple') setMode('simple');
    await startRecording();
  };

  const commitName = (): void => {
    const clean = nameDraft.trim().slice(0, 80) || 'Untitled macro';
    setNameDraft(clean);
    if (clean !== macro.name) useEditorStore.getState().mutate((m) => ({ ...m, name: clean }), { history: false });
  };

  const handleDuplicate = async (): Promise<void> => {
    const ok = await saveNow();
    if (!ok) {
      toast('error', 'Could not duplicate', 'Save your changes first.');
      return;
    }
    const copy = await duplicateMacro(macro.id);
    if (copy) useAppStore.getState().openEditor(copy.id);
  };

  const askDeleteMacro = (): void => {
    setConfirm({
      title: `Delete "${macro.name}"?`,
      message: 'This permanently removes the macro from your library, together with its run statistics.',
      detail: 'Exported .mmacro files are not affected. This cannot be undone.',
      confirmLabel: 'Delete macro',
      danger: true,
      onConfirm: async () => {
        const ok = await deleteMacro(macro.id);
        if (!ok) throw new Error('The macro could not be deleted.');
        unload();
        useAppStore.getState().goHome();
      }
    });
  };

  return (
    <header className="editor-header">
      <button className="btn btn-ghost editor-back" onClick={() => void handleBack()} disabled={leaving} title="Save and return to the library">
        {leaving ? <LoaderCircle size={14} className="spin" /> : <ArrowLeft size={15} />}
        <span>Library</span>
      </button>
      <div className="header-divider" />
      <span className="editor-macro-icon" style={{ color: macro.iconColor, background: `${macro.iconColor}16`, borderColor: `${macro.iconColor}40` }}>
        <MacroGlyph icon={macro.icon} size={16} color={macro.iconColor} />
      </span>
      <input
        className="macro-name-input"
        value={nameDraft}
        maxLength={80}
        spellCheck={false}
        aria-label="Macro name"
        title="Rename macro"
        onChange={(e) => {
          setNameDraft(e.target.value);
          useEditorStore.getState().mutate((m) => ({ ...m, name: e.target.value }), { history: false });
        }}
        onBlur={commitName}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
      <SaveStatusButton />

      <div className="header-spacer" />

      <div className="segmented mode-switch" title="Simple and Advanced edit the same macro">
        <button className={cx(mode === 'simple' && 'active')} onClick={() => setMode('simple')}>
          <ListTree size={14} />
          Simple
        </button>
        <button className={cx(mode === 'advanced' && 'active')} onClick={() => setMode('advanced')}>
          <Workflow size={14} />
          Advanced
        </button>
      </div>
      <div className="header-divider" />
      <div className="header-tool-group">
        <button className="icon-btn" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)">
          <Undo2 size={15} />
        </button>
        <button className="icon-btn" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Y)">
          <Redo2 size={15} />
        </button>
        <button className={cx('icon-btn', panelOpen && 'active')} onClick={() => setPanelOpen(!panelOpen)} title={panelOpen ? 'Hide run log' : 'Show run log'}>
          <PanelBottom size={15} />
        </button>
      </div>
      <div className="header-divider" />
      <button
        className={cx('btn btn-record', recording && 'recording')}
        onClick={() => void handleRecord()}
        disabled={(anyRun && !recording) || recordStarting}
        title={recording ? 'Stop recording (F8)' : 'Record mouse & keyboard input as editable steps (switches to Simple mode)'}
      >
        {recording ? <Square size={13} fill="currentColor" /> : <Radio size={14} />}
        <span>{recording ? 'Stop rec' : recordStarting ? 'Starting…' : 'Record'}</span>
      </button>
      {anyRun ? (
        <>
          <span className="run-live-chip" title="A macro is running">
            <span className={cx('live-dot', runInfo.mode === 'dry' ? 'dry' : 'live')} />
            {paused ? 'Paused' : runningThis ? (runInfo.mode === 'dry' ? 'Dry run' : 'Live run') : 'Other macro'}
          </span>
          <button className="btn btn-danger" onClick={() => void stopRun()} title="Stop the running macro (F8)">
            <Square size={13} fill="currentColor" />
            Stop
          </button>
        </>
      ) : (
        <>
          <button
            className="btn"
            onClick={() => startEditorRun('dry', { pauseAtStart: true })}
            disabled={runStarting || recording}
            title="Debug — a dry run that waits before the first step so you can go through the macro step by step (F10)"
          >
            <Bug size={14} />
            Debug
          </button>
          <button className="btn" onClick={() => startEditorRun('dry')} disabled={runStarting || recording} title="Dry run — simulates input and logs every step without sending real mouse or keyboard events">
            <FlaskConical size={14} />
            Dry run
          </button>
          <button className="btn btn-primary" onClick={() => startEditorRun('real')} disabled={runStarting || recording} title="Live run — sends real mouse & keyboard input. Press F8 to stop.">
            {runStarting ? <LoaderCircle size={14} className="spin" /> : <Play size={14} fill="currentColor" />}
            Run
          </button>
        </>
      )}
      <MenuButton
        className="icon-btn"
        title="More actions"
        trigger={<MoreHorizontal size={16} />}
        menuWidth={210}
        items={[
          {
            label: 'Debug as live run',
            icon: <Bug size={14} />,
            disabled: anyRun || runStarting || recording,
            onClick: () => startEditorRun('real', { pauseAtStart: true })
          },
          { label: 'Export .mmacro', separatorBefore: true, icon: <FileUp size={14} />, onClick: () => void exportMacros([useEditorStore.getState().macro ?? macro]) },
          { label: 'Duplicate macro', icon: <Copy size={14} />, onClick: () => void handleDuplicate() },
          { label: 'Delete macro', icon: <Trash2 size={14} />, danger: true, separatorBefore: true, onClick: askDeleteMacro }
        ]}
      />
    </header>
  );
}

export function RecordBar() {
  const active = useRecordStore((s) => s.state.active);
  const startedAt = useRecordStore((s) => s.startedAt);
  const stepsCount = useRecordStore((s) => s.stepsCount);
  const stopping = useRecordStore((s) => s.stopping);
  const stopRecording = useRecordStore((s) => s.stopRecording);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(t);
  }, [active]);

  if (!active) return null;
  const secs = Math.max(0, (now - (startedAt ?? now)) / 1000);
  return (
    <div className="record-bar" role="status">
      <span className="record-dot" />
      <strong>Recording input</strong>
      <span className="record-bar-msg">Use the mouse and keyboard as usual — every action is converted into editable steps in the timeline. The app’s Stop click is ignored.</span>
      <span className="record-bar-time">
        {Math.floor(secs / 60)}:{Math.floor(secs % 60).toString().padStart(2, '0')}
      </span>
      <span className="record-bar-count">{stepsCount} step{stepsCount === 1 ? '' : 's'}</span>
      <button className="btn btn-danger btn-sm" onClick={() => void stopRecording()} disabled={stopping}>
        <Square size={12} fill="currentColor" />
        {stopping ? 'Stopping…' : 'Stop recording (F8)'}
      </button>
    </div>
  );
}
