import { Pause, Play, Radio, Square, StepForward } from 'lucide-react';
import { sendDebugCommand } from '../../stores/debugStore';
import { useRunElapsed, useRunStore } from '../../stores/runStore';
import { cx, formatElapsed } from '../../utils/format';

/** Floating status bar shown on the Home screen while a macro runs. */
export function RunBanner() {
  const info = useRunStore((s) => s.info);
  const logs = useRunStore((s) => s.logs);
  const stopRun = useRunStore((s) => s.stopRun);
  const paused = useRunStore((s) => s.paused);
  const pausePending = useRunStore((s) => s.pausePending);
  const elapsed = useRunElapsed();

  if (!info) return null;
  const lastLog = [...logs].reverse().find((l) => l.kind !== 'system');

  return (
    <div className={cx('run-banner', info.mode === 'dry' ? 'run-banner-dry' : 'run-banner-live')} role="status">
      <span className="run-banner-dot" />
      <div className="run-banner-text">
        <div className="run-banner-title">
          <span className="run-banner-mode">{info.mode === 'dry' ? 'DRY RUN' : 'LIVE RUN'}{paused && ' · PAUSED'}</span>
          <span className="run-banner-name">{info.macroName}</span>
        </div>
        <div className="run-banner-sub">{lastLog ? lastLog.message : 'Waiting for the first step…'}</div>
      </div>
      <span className="run-banner-time">{formatElapsed(elapsed)}</span>
      {paused ? (
        <>
          <button className="btn btn-sm" onClick={() => sendDebugCommand({ type: 'step' })} title="Run one step (F10)">
            <StepForward size={12} />
            Step
          </button>
          <button className="btn btn-sm" onClick={() => sendDebugCommand({ type: 'continue' })} title="Continue the run (F7)">
            <Play size={12} />
            Continue
          </button>
        </>
      ) : (
        <button className="btn btn-sm" onClick={() => sendDebugCommand({ type: 'pause' })} disabled={pausePending} title="Pause before the next step">
          <Pause size={12} />
          Pause
        </button>
      )}
      <button className="btn btn-danger btn-sm" onClick={() => void stopRun()} title="Stop the run (F8)">
        <Square size={12} fill="currentColor" />
        Stop
      </button>
      <Radio size={13} className="run-banner-icon" />
    </div>
  );
}
