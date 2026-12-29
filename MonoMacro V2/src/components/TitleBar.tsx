import { CircleDot, Radio, Settings as SettingsIcon } from 'lucide-react';
import { useAppStore } from '../stores/appStore';
import { useEditorStore } from '../stores/editorStore';
import { useRecordStore } from '../stores/recordStore';
import { useRunStore } from '../stores/runStore';
import { cx } from '../utils/format';
import { WindowControls, dragWindow } from './WindowControls';

export function TitleBar() {
  const screen = useAppStore((s) => s.screen);
  const info = useAppStore((s) => s.info);
  const backend = useAppStore((s) => s.backend);
  const openSettings = useAppStore((s) => s.openSettings);
  const macroName = useEditorStore((s) => (screen.name === 'editor' ? s.macro?.name : null));
  const runInfo = useRunStore((s) => s.info);
  const paused = useRunStore((s) => !!s.paused);
  const recording = useRecordStore((s) => s.state.active);

  const okCount = backend ? [backend.input.ok, backend.screen.ok, backend.recorder.ok].filter(Boolean).length : 0;
  const backendState = !backend ? 'checking' : okCount === 3 ? 'ok' : okCount === 0 ? 'off' : 'partial';

  return (
    <header className="titlebar" onMouseDown={dragWindow}>
      <div className="titlebar-brand">
        <span className="brand-mark">M</span>
        <span className="brand-name">MONOMACRO</span>
        {info && <span className="brand-version">v{info.version}</span>}
      </div>
      <div className="titlebar-sep" />
      <div className="titlebar-context">
        {screen.name === 'home' ? (
          <span>Macro Library</span>
        ) : (
          <>
            <span className="titlebar-context-dim">Editor</span>
            <span className="titlebar-context-slash">/</span>
            <span className="titlebar-context-name">{macroName ?? '…'}</span>
          </>
        )}
      </div>
      <div className="titlebar-spacer" />
      <div className="titlebar-status">
        {runInfo && (
          <span className={cx('status-chip', runInfo.mode === 'dry' ? 'chip-dry' : 'chip-live')}>
            <Radio size={11} className={paused ? undefined : 'pulse'} />
            {runInfo.mode === 'dry' ? 'DRY RUN' : 'LIVE RUN'}
            {paused && ' · PAUSED'}
          </span>
        )}
        {recording && (
          <span className="status-chip chip-rec">
            <CircleDot size={11} className="pulse" />
            REC
          </span>
        )}
        <button
          className={cx('status-chip', 'status-chip-btn', `chip-backend-${backendState}`)}
          title={backend ? `Input: ${backend.input.ok ? 'ready' : 'unavailable'} · Screen: ${backend.screen.ok ? 'ready' : 'unavailable'} · Recorder: ${backend.recorder.ok ? 'ready' : 'unavailable'}` : 'Checking the Windows backend…'}
          onClick={() => openSettings(true)}
        >
          <span className={cx('dot', backendState === 'ok' ? 'dot-ok' : backendState === 'checking' ? 'dot-warn' : backendState === 'partial' ? 'dot-warn' : 'dot-err')} />
          {backendState === 'ok' ? 'BACKEND READY' : backendState === 'checking' ? 'CHECKING' : backendState === 'partial' ? 'BACKEND PARTIAL' : 'BACKEND OFFLINE'}
        </button>
        <button className="icon-btn titlebar-btn" title="Settings" onClick={() => openSettings(true)}>
          <SettingsIcon size={14} />
        </button>
      </div>
      <WindowControls />
    </header>
  );
}
