/** Collapsible, resizable run log drawer shown under the editor stage. */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronDown, CircleCheck, CirclePause, CircleX, Copy, Eraser, Info, LoaderCircle, Save, Search, Square, TriangleAlert } from 'lucide-react';
import { stepLabels } from '@core/project';
import { formatMs, matches } from '@core/util';
import { revealNode } from '../../stores/editorActions';
import { useEditorStore } from '../../stores/editorStore';
import { copyRunLog, saveRunLog, useRunElapsed, useRunStore, type RunLogEntry } from '../../stores/runStore';
import { cx, formatElapsed } from '../../utils/format';

const HEIGHT_KEY = 'mm.runLogHeight';
const MIN_HEIGHT = 110;
const DEFAULT_HEIGHT = 212;

type LogFilter = 'all' | 'steps' | 'issues';

const FILTERS: Array<{ id: LogFilter; label: string; title: string }> = [
  { id: 'all', label: 'All', title: 'Show every entry' },
  { id: 'steps', label: 'Steps', title: 'Show executed steps only' },
  { id: 'issues', label: 'Issues', title: 'Show warnings and errors only' }
];

/** Task filter for the lines of the main script. No task can have this name. */
const MAIN = '\n';

function passes(entry: RunLogEntry, filter: LogFilter): boolean {
  if (filter === 'steps') return entry.kind === 'action';
  if (filter === 'issues') return entry.kind === 'warn' || entry.kind === 'error';
  return true;
}

function clampHeight(h: number): number {
  return Math.round(Math.max(MIN_HEIGHT, Math.min(window.innerHeight * 0.6, h)));
}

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
  const paused = useRunStore((s) => s.paused);
  const logs = useRunStore((s) => s.logs);
  const finished = useRunStore((s) => s.finished);
  const setPanelOpen = useRunStore((s) => s.setPanelOpen);
  const clearLogs = useRunStore((s) => s.clearLogs);
  const stopRun = useRunStore((s) => s.stopRun);
  const tasks = useRunStore((s) => s.tasks);
  const stopTask = useRunStore((s) => s.stopTask);
  const macro = useEditorStore((s) => s.doc);
  const elapsed = useRunElapsed();
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Follow new entries unless the user scrolled up to read older ones. */
  const followRef = useRef(true);
  const [filter, setFilter] = useState<LogFilter>('all');
  const [query, setQuery] = useState('');
  const [chosenTask, setTask] = useState('');
  const [height, setHeight] = useState(() => clampHeight(Number(localStorage.getItem(HEIGHT_KEY)) || DEFAULT_HEIGHT));

  const nodeLabels = useMemo(() => (macro ? stepLabels(macro) : new Map<string, string>()), [macro]);

  const taskNames = useMemo(() => [...new Set([...tasks.map((t) => t.name), ...logs.flatMap((l) => l.task ?? [])])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), [tasks, logs]);
  // The task may be from an earlier run.
  const task = taskNames.length > 0 && (chosenTask === MAIN || taskNames.includes(chosenTask)) ? chosenTask : '';

  const visible = useMemo(
    () => logs.filter((l) => passes(l, filter) && (!task || (l.task ?? MAIN) === task) && (!query.trim() || matches(`${l.message} ${(l.nodeId && nodeLabels.get(l.nodeId)) || ''}`, query))),
    [logs, filter, task, query, nodeLabels]
  );

  const lastId = visible[visible.length - 1]?.id;
  useEffect(() => {
    const el = scrollRef.current;
    if (panelOpen && el && followRef.current) el.scrollTop = el.scrollHeight;
  }, [lastId, panelOpen, height]);

  if (!panelOpen) return null;

  const running = !!info;
  const errorCount = logs.filter((l) => l.kind === 'error').length;
  const warnCount = logs.filter((l) => l.kind === 'warn').length;
  const status = paused ? 'PAUSED' : running ? (info.mode === 'dry' ? 'DRY RUN' : 'LIVE RUN') : finished ? finished.result.status.toUpperCase() : 'IDLE';
  const statusTone = running ? (info.mode === 'dry' && !paused ? 'dry' : 'live') : finished ? finished.result.status : 'idle';

  const startResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const base = height;
    let next = base;
    const onMove = (ev: PointerEvent): void => {
      next = clampHeight(base + startY - ev.clientY);
      setHeight(next);
    };
    const finish = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      localStorage.setItem(HEIGHT_KEY, String(next));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  return (
    <section className={cx('run-log', running && !paused && 'is-running')} style={{ height }} aria-label="Run log">
      <div
        className="run-log-resize"
        title="Drag to resize · double-click to reset"
        onPointerDown={startResize}
        onDoubleClick={() => {
          setHeight(DEFAULT_HEIGHT);
          localStorage.removeItem(HEIGHT_KEY);
        }}
      />
      <header className="run-log-head">
        <span className={cx('run-log-dot', `tone-${statusTone}`)} />
        <span className="run-log-title">Run log</span>
        <span className={cx('run-log-status', `tone-${statusTone}`)}>{status}</span>
        {running && <span className="run-log-macro" title={info.macroName}>{info.macroName}</span>}
        {!running && finished && <span className="run-log-macro" title={finished.macroName}>{finished.macroName} · {finished.mode === 'dry' ? 'dry' : 'live'}</span>}
        <span className="run-log-spacer" />
        {logs.length > 0 && (
          <span className="run-log-counts">
            {visible.length !== logs.length && `${visible.length} of `}
            {logs.length} entr{logs.length === 1 ? 'y' : 'ies'}
            {warnCount > 0 && <span className="count-warn"> · {warnCount} warning{warnCount === 1 ? '' : 's'}</span>}
            {errorCount > 0 && <span className="count-err"> · {errorCount} error{errorCount === 1 ? '' : 's'}</span>}
          </span>
        )}
        <span className="run-log-elapsed" title="Run time, pauses excluded">{formatElapsed(elapsed)}</span>
        <div className="run-log-filters" role="group" aria-label="Filter log entries">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={cx(filter === f.id && 'active')} aria-pressed={filter === f.id} title={f.title} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        {taskNames.length > 0 && (
          <select className={cx('run-log-task', task && 'active')} value={task} aria-label="Show the lines of one task" title="Show the lines of one task" onChange={(e) => setTask(e.target.value)}>
            <option value="">All tasks</option>
            <option value={MAIN}>Main script</option>
            {taskNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
        <label className="run-log-search">
          <Search size={11} />
          <input type="text" value={query} placeholder="Search" aria-label="Search the log" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button className="icon-btn icon-btn-xs" title="Copy the whole log" onClick={() => void copyRunLog()} disabled={logs.length === 0}>
          <Copy size={13} />
        </button>
        <button className="icon-btn icon-btn-xs" title="Save the whole log to a text file" onClick={() => void saveRunLog()} disabled={logs.length === 0}>
          <Save size={13} />
        </button>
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

      {running && tasks.length > 0 && (
        <div className="run-tasks" aria-label="Running tasks">
          {tasks.map((t) => {
            const step = t.nodeId ? nodeLabels.get(t.nodeId) : undefined;
            return (
              <span key={t.id} className={cx('run-task', t.paused && 'is-paused')}>
                {t.paused ? <CirclePause size={11} /> : <LoaderCircle size={11} className={cx(!paused && 'spin')} />}
                <button type="button" className="run-task-name" title={step ? `At: ${step}. Click to show the step.` : 'Between two steps'} disabled={!step} onClick={() => t.nodeId && revealNode(t.nodeId)}>
                  {t.name}
                </button>
                <button type="button" className="icon-btn icon-btn-xs danger-hover" title={`Stop only the task ${t.name}`} aria-label={`Stop the task ${t.name}`} onClick={() => void stopTask(t.id)}>
                  <Square size={9} fill="currentColor" />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div
        ref={scrollRef}
        className="run-log-body"
        onScroll={(e) => {
          const el = e.currentTarget;
          followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {logs.length === 0 ? (
          <div className="run-log-empty">
            <Info size={13} />
            <span>
              Nothing logged yet. Use <strong>Dry run</strong> to simulate the macro safely, <strong>Debug</strong> (F10) to go through it one step at a time, or <strong>Run</strong> (F9) to send real input. Every step and log message appears here.
            </span>
          </div>
        ) : visible.length === 0 ? (
          <div className="run-log-empty">
            <Search size={13} />
            <span>No entries match the filter.</span>
          </div>
        ) : (
          visible.map((entry) => {
            const nodeId = entry.nodeId;
            const label = nodeId ? nodeLabels.get(nodeId) : undefined;
            return (
              <div key={entry.id} className={cx('log-row', `log-${entry.kind}`)}>
                <span className="log-time">{typeof entry.elapsedMs === 'number' ? formatMs(entry.elapsedMs) : ''}</span>
                <span className="log-icon">
                  <LogIcon entry={entry} />
                </span>
                {entry.task && (
                  <button type="button" className="log-node log-task" title="Show only the lines of this task" onClick={() => setTask(entry.task === task ? '' : (entry.task ?? ''))}>
                    {entry.task}
                  </button>
                )}
                <span className="log-msg">{entry.message}</span>
                {nodeId && label && (
                  <button type="button" className="log-node" title="Show this step" onClick={() => revealNode(nodeId)}>
                    {label}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
