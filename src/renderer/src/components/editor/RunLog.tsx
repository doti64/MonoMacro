/** Collapsible run log drawer shown under the editor stage. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, CircleCheck, CircleX, Eraser, Info, Square, TriangleAlert } from 'lucide-react';
import { getDef } from '@core/flow';
import { formatMs } from '@core/util';
import { useEditorStore } from '../../stores/editorStore';
import { useRunStore, type RunLogEntry } from '../../stores/runStore';
import { cx, formatElapsed } from '../../utils/format';

function LogIcon({ entry }: { entry: RunLogEntry }) {
  switch (entry.kind) {
    case 'error':
      return <CircleX size={13} />;
    case 'warn':
      return <TriangleAlert size={13} />;
    case 'success':
      return <CircleCheck size={13} />;
    case 'system':
      return <span className="log-sys-dot" />;
    default:
      return <Info size={13} />;
  }
}

export function RunLog() {
  const panelOpen = useRunStore((s) => s.panelOpen);
  const info = useRunStore((s) => s.info);
  const logs = useRunStore((s) => s.logs);
  const finished = useRunStore((s) => s.finished);
  const setPanelOpen = useRunStore((s) => s.setPanelOpen);
  const clearLogs = useRunStore((s) => s.clearLogs);
  const stopRun = useRunStore((s) => s.stopRun);
  const macro = useEditorStore((s) => s.macro);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!info) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(t);
  }, [info]);

  useEffect(() => {
    if (!panelOpen) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length, panelOpen]);

  const nodeLabels = useMemo(() => {
    const map = new Map<string, string>();
    if (macro) {
      for (const a of macro.actions) map.set(a.id, a.label?.trim() || getDef(a.type).title);
    }
    return map;
  }, [macro]);

  if (!panelOpen) return null;

  const running = !!info;
  const errorCount = logs.filter((l) => l.kind === 'error').length;
  const warnCount = logs.filter((l) => l.kind === 'warn').length;
  const elapsed = info ? now - info.startedAt : finished ? finished.result.durationMs : 0;
  const status = running ? (info.mode === 'dry' ? 'DRY RUN' : 'LIVE RUN') : finished ? finished.result.status.toUpperCase() : 'IDLE';
  const statusTone = running ? (info.mode === 'dry' ? 'dry' : 'live') : finished ? finished.result.status : 'idle';

  return (
    <section className={cx('run-log', running && 'is-running')} aria-label="Run log">
      <header className="run-log-head">
        <span className={cx('run-log-dot', `tone-${statusTone}`)} />
        <span className="run-log-title">Run log</span>
        <span className={cx('run-log-status', `tone-${statusTone}`)}>{status}</span>
        {running && <span className="run-log-macro" title={info.macroName}>{info.macroName}</span>}
        {!running && finished && <span className="run-log-macro" title={finished.macroName}>{finished.macroName} · {finished.mode === 'dry' ? 'dry' : 'live'}</span>}
        <span className="run-log-spacer" />
        {logs.length > 0 && (
          <span className="run-log-counts">
            {logs.length} entr{logs.length === 1 ? 'y' : 'ies'}
            {warnCount > 0 && <span className="count-warn"> · {warnCount} warning{warnCount === 1 ? '' : 's'}</span>}
            {errorCount > 0 && <span className="count-err"> · {errorCount} error{errorCount === 1 ? '' : 's'}</span>}
          </span>
        )}
        <span className="run-log-elapsed" title="Elapsed time">{formatElapsed(elapsed)}</span>
        <button className="icon-btn icon-btn-xs" title="Clear the log" onClick={clearLogs} disabled={logs.length === 0}>
          <Eraser size={13} />
        </button>
        {running && (
          <button className="btn btn-danger btn-xs" onClick={() => void stopRun()} title="Stop the run (F8)">
            <Square size={10} fill="currentColor" />
            Stop
          </button>
        )}
        <button className="icon-btn icon-btn-xs" title="Hide run log" onClick={() => setPanelOpen(false)}>
          <ChevronDown size={14} />
        </button>
      </header>

      <div ref={scrollRef} className="run-log-body">
        {logs.length === 0 ? (
          <div className="run-log-empty">
            <Info size={13} />
            <span>
              No runs yet. Use <strong>Dry run</strong> to simulate the macro safely, or <strong>Run</strong> (F9) to send real input. Every step and log message appears here.
            </span>
          </div>
        ) : (
          logs.map((entry) => (
            <div key={entry.id} className={cx('log-row', `log-${entry.kind}`)}>
              <span className="log-time">{typeof entry.elapsedMs === 'number' ? formatMs(entry.elapsedMs) : ''}</span>
              <span className="log-icon">
                <LogIcon entry={entry} />
              </span>
              <span className="log-msg">{entry.message}</span>
              {entry.nodeId && nodeLabels.get(entry.nodeId) && <span className="log-node">{nodeLabels.get(entry.nodeId)}</span>}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
