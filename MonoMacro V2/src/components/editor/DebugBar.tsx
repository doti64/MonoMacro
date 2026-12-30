/** Debugger strip above the run log: pause / continue / step controls and where the run is held. */
import { Bug, Pause, Play, Redo2, StepForward } from 'lucide-react';
import { useMemo } from 'react';
import { literalExpression } from '@core/expressions';
import { stepLabels } from '@core/project';
import type { PauseReason } from '@shared/engine';
import { revealNode } from '../../stores/editorActions';
import { sendDebugCommand } from '../../stores/debugStore';
import { useEditorStore } from '../../stores/editorStore';
import { useRunStore } from '../../stores/runStore';
import { cx } from '../../utils/format';

const REASONS: Record<PauseReason, string> = {
  start: 'before first step',
  breakpoint: 'breakpoint',
  step: 'step',
  pause: 'paused by you',
  'run-to': 'reached step'
};

export function DebugBar() {
  const info = useRunStore((s) => s.info);
  const paused = useRunStore((s) => s.paused);
  const stepping = useRunStore((s) => s.stepping);
  const pausePending = useRunStore((s) => s.pausePending);
  const macro = useEditorStore((s) => s.doc);
  const labels = useMemo(() => (macro ? stepLabels(macro) : new Map<string, string>()), [macro]);

  if (!info) return null;

  const label = (id: string): string => labels.get(id) ?? 'step';
  const focusHint = info.mode === 'real' ? ' Use the hotkey to keep the target window focused.' : '';
  const state = paused ? 'PAUSED' : pausePending ? 'PAUSING' : stepping ? 'STEPPING' : 'RUNNING';
  const known = !!paused && labels.has(paused.nodeId);

  return (
    <>
    {paused && paused.variables.length > 0 && (
      <div className="debug-vars" aria-label="Variables">
        {paused.variables.map((v) => (
          <span key={v.name} title={`${v.shared ? 'Shared' : 'Local'} variable ${v.name} = ${literalExpression(v.value)}`}>
            <span className="debug-dim">{v.name}</span> {literalExpression(v.value)}
          </span>
        ))}
      </div>
    )}
    <section className={cx('debug-bar', paused && 'is-paused')} aria-label="Debugger">
      <div className="debug-controls">
        {paused ? (
          <button type="button" className="btn btn-primary btn-xs" onClick={() => sendDebugCommand({ type: 'continue' })} title={`Continue to the next breakpoint (F7).${focusHint}`}>
            <Play size={11} fill="currentColor" />
            Continue
            <span className="debug-key">F7</span>
          </button>
        ) : (
          <button type="button" className="btn btn-xs" disabled={pausePending} onClick={() => sendDebugCommand({ type: 'pause' })} title="Pause before the next step (F7)">
            <Pause size={11} />
            Pause
            <span className="debug-key">F7</span>
          </button>
        )}
        <button type="button" className="btn btn-xs" disabled={!paused} onClick={() => sendDebugCommand({ type: 'step' })} title={`Run one instruction, entering branches and loops (F10).${focusHint}`}>
          <StepForward size={11} />
          Step
          <span className="debug-key">F10</span>
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={!paused}
          onClick={() => sendDebugCommand({ type: 'step-over' })}
          title={`Run this step including everything nested in it (Shift+F10).${focusHint}`}
        >
          <Redo2 size={11} />
          Step over
          <span className="debug-key">Shift+F10</span>
        </button>
      </div>
      <span className="debug-state">
        <Bug size={12} />
        {state}
      </span>
      {paused && (
        <>
          <button type="button" className="debug-next" disabled={!known} onClick={() => revealNode(paused.nodeId)} title="The step that runs next — click to show it">
            <span className="debug-dim">next</span> {label(paused.nodeId)}
          </button>
          <span className="debug-facts">
            <span>{REASONS[paused.reason]}</span>
            {paused.task && <span title="The other tasks wait until you continue">task {paused.task}</span>}
            <span title="Instructions executed so far, including this one">#{paused.step}</span>
            {(paused.repeat > 1 || macro?.settings.repeat !== 1) && <span>repeat {paused.repeat}</span>}
            {paused.loops.map((l) => (
              <span key={l.nodeId}>
                {label(l.nodeId)} {l.iteration}
                {l.total !== null && `/${l.total}`}
              </span>
            ))}
            {paused.cursor && (
              <span title={info.mode === 'dry' ? 'Simulated cursor position' : 'Cursor position'}>
                cursor {paused.cursor.x},{paused.cursor.y}
              </span>
            )}
          </span>
        </>
      )}
    </section>
    </>
  );
}
