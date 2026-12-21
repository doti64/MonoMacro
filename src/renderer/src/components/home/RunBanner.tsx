import { useEffect, useState } from 'react';
import { Radio, Square } from 'lucide-react';
import { useRunStore } from '../../stores/runStore';
import { cx, formatElapsed } from '../../utils/format';

/** Floating status bar shown on the Home screen while a macro runs. */
export function RunBanner() {
  const info = useRunStore((s) => s.info);
  const logs = useRunStore((s) => s.logs);
  const stopRun = useRunStore((s) => s.stopRun);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!info) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(t);
  }, [info]);

  if (!info) return null;
  const lastLog = [...logs].reverse().find((l) => l.kind !== 'system');

  return (
    <div className={cx('run-banner', info.mode === 'dry' ? 'run-banner-dry' : 'run-banner-live')} role="status">
      <span className="run-banner-dot" />
      <div className="run-banner-text">
        <div className="run-banner-title">
          <span className="run-banner-mode">{info.mode === 'dry' ? 'DRY RUN' : 'LIVE RUN'}</span>
          <span className="run-banner-name">{info.macroName}</span>
        </div>
        <div className="run-banner-sub">{lastLog ? lastLog.message : 'Waiting for the first step…'}</div>
      </div>
      <span className="run-banner-time">{formatElapsed(now - info.startedAt)}</span>
      <button className="btn btn-danger btn-sm" onClick={() => void stopRun()} title="Stop the run (F8)">
        <Square size={12} fill="currentColor" />
        Stop
      </button>
      <Radio size={13} className="run-banner-icon" />
    </div>
  );
}
