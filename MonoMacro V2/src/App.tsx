/**
 * Application shell: bootstraps stored data + settings, subscribes to
 * main-process streams (runs, recording, global hotkeys, close-flush) and
 * renders the title bar, the active screen and global dialogs/toasts.
 */
import { useEffect, useRef } from 'react';
import { LoaderCircle, TriangleAlert } from 'lucide-react';
import { toast, useAppStore } from './stores/appStore';
import { handleDebugHotkey, sendDebugCommand, startEditorRun } from './stores/debugStore';
import { useEditorStore } from './stores/editorStore';
import { useRecordStore } from './stores/recordStore';
import { useRunStore } from './stores/runStore';
import { cx } from './utils/format';
import { TitleBar } from './components/TitleBar';
import { ConfirmDialog } from './components/common/ConfirmDialog';
import { PromptDialog } from './components/common/PromptDialog';
import { Toasts } from './components/common/Toasts';
import { HelpDialog } from './components/dialogs/HelpDialog';
import { SettingsDialog } from './components/dialogs/SettingsDialog';
import { EditorScreen, useStreamSubscriptions } from './screens/EditorScreen';
import { HomeScreen } from './screens/HomeScreen';

function BootScreen({ error }: { error: string | null }) {
  const bootstrap = useAppStore((s) => s.bootstrap);
  return (
    <div className="boot-screen">
      <div className={cx('boot-card', error && 'is-error')}>
        <span className="brand-mark boot-mark">{error ? <TriangleAlert size={20} /> : <LoaderCircle size={20} className="spin" />}</span>
        <div className="boot-title">MonoMacro</div>
        {error ? (
          <>
            <p className="boot-msg">The library could not be loaded.</p>
            <p className="boot-detail">{error}</p>
            <button className="btn btn-primary" onClick={() => void bootstrap()}>
              Try again
            </button>
          </>
        ) : (
          <p className="boot-msg">Loading your macro library…</p>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const booting = useAppStore((s) => s.booting);
  const ready = useAppStore((s) => s.ready);
  const bootError = useAppStore((s) => s.bootError);
  const screen = useAppStore((s) => s.screen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const helpOpen = useAppStore((s) => s.helpOpen);
  const booted = useRef(false);

  useStreamSubscriptions();

  /* ---- One-time bootstrap ---- */
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void useAppStore.getState().bootstrap();
  }, []);

  /* ---- Global hotkeys (F8 stop, F9 run live / continue, F7 + F10 debugger) ---- */
  useEffect(() => {
    return window.monomacro.onHotkey((ev) => {
      if (ev.action === 'stop') {
        if (useRunStore.getState().info) void useRunStore.getState().stopRun();
        if (useRecordStore.getState().state.active) void useRecordStore.getState().stopRecording();
        return;
      }
      if (ev.action === 'pause' || ev.action === 'step' || ev.action === 'step-over') {
        handleDebugHotkey(ev.action, false);
        return;
      }
      if (ev.action === 'run') {
        if (useRunStore.getState().paused) {
          sendDebugCommand({ type: 'continue' });
          return;
        }
        const app = useAppStore.getState();
        const ed = useEditorStore.getState();
        if (useRunStore.getState().info) {
          toast('warn', 'A macro is already running', 'Press F8 to stop it first.');
          return;
        }
        if (useRecordStore.getState().state.active) {
          toast('warn', 'Recording is active', 'Stop the recording before running a macro.');
          return;
        }
        if (app.screen.name !== 'editor' || !ed.macro) {
          toast('info', 'Nothing to run', 'Open a macro in the editor first — F9 runs the macro open in the editor live.');
          return;
        }
        startEditorRun('real', { source: 'hotkey' });
      }
    });
  }, []);

  /* ---- Close handshake: flush pending edits before the window goes away ---- */
  useEffect(() => {
    return window.monomacro.app.onFlushRequest(() => {
      void (async () => {
        try {
          const st = useEditorStore.getState();
          if (st.macro && st.dirty) {
            const ok = await st.saveNow();
            if (!ok) {
              const cur = useEditorStore.getState().macro;
              if (cur && cur.id === st.macro.id) await window.monomacro.recovery.write(cur).catch(() => undefined);
            }
          }
        } catch {
          /* best effort — never block the window from closing */
        } finally {
          window.monomacro.app.flushDone();
        }
      })();
    });
  }, []);

  if (booting && !ready) return <BootScreen error={null} />;
  if (!ready) return <BootScreen error={bootError ?? 'Unknown startup error.'} />;

  return (
    <div className="app">
      <TitleBar />
      <div className="app-body">
        {screen.name === 'home' ? <HomeScreen /> : <EditorScreen key={screen.macroId} macroId={screen.macroId} />}
      </div>
      <ConfirmDialog />
      <PromptDialog />
      {settingsOpen && <SettingsDialog />}
      {helpOpen && <HelpDialog />}
      <Toasts />
    </div>
  );
}
