/** Plain-text formatting of run logs (used by "Save log" and "Copy log"). */
import { formatClockTime } from './util';

export interface LogLine {
  kind: string;
  message: string;
  /** Wall-clock timestamp. */
  time: number;
  /** Milliseconds since the run started (pauses excluded). */
  elapsedMs?: number;
  /** Label of the step that produced the line. */
  step?: string;
  /** Name of the task; none for the main script. */
  task?: string;
}

export interface LogMeta {
  macroName: string;
  mode?: 'real' | 'dry';
  startedAt?: number;
  /** Final status, or "running" / "paused" while the run is active. */
  status?: string;
  /** Oldest lines that no longer fit in the log buffer. */
  dropped?: number;
}

function localStamp(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatRunLog(lines: LogLine[], meta: LogMeta): string {
  const out = ['MonoMacro run log', `Macro:   ${meta.macroName}`];
  if (meta.mode) out.push(`Mode:    ${meta.mode === 'dry' ? 'Dry run' : 'Live run'}`);
  if (meta.startedAt) out.push(`Started: ${localStamp(meta.startedAt)}`);
  if (meta.status) out.push(`Status:  ${meta.status}`);
  out.push(`Entries: ${lines.length}`);
  if (meta.dropped) out.push(`Note:    the oldest ${meta.dropped} entries were dropped to limit memory use`);
  out.push('-'.repeat(72));
  for (const l of lines) {
    const elapsed = typeof l.elapsedMs === 'number' ? `+${(l.elapsedMs / 1000).toFixed(3)}s` : '';
    const step = l.step ? ` [${l.step}]` : '';
    const task = l.task ? `(${l.task}) ` : '';
    // Continuation lines are indented so each entry stays recognisable.
    const message = l.message.replace(/\r?\n/g, '\n    ');
    out.push(`${formatClockTime(l.time)}  ${elapsed.padStart(11)}  ${l.kind.toUpperCase().padEnd(7)}  ${task}${message}${step}`);
  }
  return `${out.join('\n')}\n`;
}

/** e.g. "Auto Clicker log 2026-01-31 14-05-09" (without extension, not sanitised). */
export function runLogFileName(macroName: string, ts: number): string {
  return `${macroName} log ${localStamp(ts).replace(/:/g, '-')}`;
}
