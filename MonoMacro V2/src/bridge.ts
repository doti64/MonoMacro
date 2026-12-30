/** Implements `window.monomacro` on top of the commands in `src-tauri/src/commands.rs`. */
import { invoke } from '@tauri-apps/api/core';
import type { Macro, MacroStats } from '@core/types';
import type { ActiveTask, HotkeyEvent, MonoMacroApi, RecordState, RecordStreamEvent, RunStreamEvent, Unsubscribe } from '@shared/api';
import type { RecordedStep } from '@shared/engine';

/* ---- Commands ---- */

/** Errors arrive as plain text. */
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
}

let last: Promise<unknown> = Promise.resolve();

/** For commands that change stored data: they run in the order they were given. */
function inOrder<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const next = last.then(() => call<T>(command, args));
  last = next.catch(() => undefined);
  return next;
}

/* ---- Events ---- */

type AppEvent =
  | RunStreamEvent
  | { type: 'record-state'; state: RecordState }
  | { type: 'record-steps'; sessionId: string; steps: RecordedStep[] }
  | { type: 'hotkey'; action: HotkeyEvent['action'] }
  | { type: 'flush' };

interface Batch {
  events: AppEvent[];
  next: number;
  lost: number;
  node: string | null;
  tasks: ActiveTask[];
  nodeVersion: number;
}

class Listeners<T> {
  private readonly all = new Set<(value: T) => void>();

  readonly add = (cb: (value: T) => void): Unsubscribe => {
    this.all.add(cb);
    listen();
    return () => void this.all.delete(cb);
  };

  emit(value: T): void {
    for (const cb of [...this.all]) {
      try {
        cb(value);
      } catch (err) {
        console.error('[monomacro] An event could not be handled:', err);
      }
    }
  }
}

const onRun = new Listeners<RunStreamEvent[]>();
const onRecord = new Listeners<RecordStreamEvent>();
const onHotkey = new Listeners<HotkeyEvent>();
const onFlush = new Listeners<void>();

let runId = '';
let active = '';

function dispatch(batch: Batch): void {
  let run: RunStreamEvent[] = [];
  const flush = (): void => {
    if (run.length > 0) onRun.emit(run);
    run = [];
  };
  if (batch.lost > 0 && runId) {
    const message = `${batch.lost.toLocaleString('en-US')} older log lines were skipped.`;
    run.push({ type: 'log', runId, level: 'warn', message, elapsedMs: 0, time: Date.now() });
  }
  for (const ev of batch.events) {
    switch (ev.type) {
      case 'record-state':
        flush();
        onRecord.emit({ type: 'state', state: ev.state });
        break;
      case 'record-steps':
        flush();
        onRecord.emit({ type: 'steps', sessionId: ev.sessionId, steps: ev.steps });
        break;
      case 'hotkey':
        flush();
        onHotkey.emit({ action: ev.action });
        break;
      case 'flush':
        flush();
        onFlush.emit();
        break;
      default:
        if (ev.type === 'started') runId = ev.runId;
        run.push(ev);
    }
  }
  const now = JSON.stringify([batch.node, batch.tasks]);
  if (now !== active) {
    run.push({ type: 'active', runId, nodeId: batch.node, tasks: batch.tasks });
    active = now;
  }
  flush();
}

let listening = false;

/** Asks for events for as long as the page exists. Starts with the first listener. */
function listen(): void {
  if (listening) return;
  listening = true;
  void (async () => {
    // Let all parts of the UI subscribe first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    let after: number | null = null;
    let nodeVersion = 0;
    for (;;) {
      try {
        after ??= await call<number>('events_start');
        const batch: Batch = await call<Batch>('events_next', { after, nodeVersion });
        after = batch.next;
        nodeVersion = batch.nodeVersion;
        dispatch(batch);
      } catch (err) {
        console.error('[monomacro] Events are unavailable:', err);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  })();
}

/* ---- API ---- */

const api: MonoMacroApi = {
  app: {
    getInfo: () => call('app_info'),
    setTitleBar: (theme) => call('app_theme', { theme }),
    onFlushRequest: (cb) => onFlush.add(cb),
    flushDone: () => void inOrder('app_flush_done')
  },
  macros: {
    list: () => inOrder('macros_list'),
    get: (id) => inOrder('macros_get', { id }),
    // Returns the object that was sent: the editor compares it with its copy.
    save: async (macro) => ({ ...macro, ...(await inOrder<{ updatedAt: string; stats: MacroStats }>('macros_save', { mac: macro })) }),
    create: (input) => inOrder('macros_create', { input }),
    remove: (id) => inOrder('macros_remove', { id }),
    duplicate: (id) => inOrder('macros_duplicate', { id })
  },
  folders: {
    list: () => inOrder('folders_list'),
    add: (name) => inOrder('folders_add', { name }),
    rename: (id, name) => inOrder('folders_rename', { id, name }),
    remove: (id) => inOrder('folders_remove', { id })
  },
  recovery: {
    get: () => inOrder('recovery_get'),
    write: (macro: Macro) => inOrder('recovery_write', { mac: macro }),
    clear: () => inOrder('recovery_clear')
  },
  settings: {
    get: () => inOrder('settings_get'),
    update: (patch) => inOrder('settings_update', { patch })
  },
  webhooks: {
    list: () => call('webhooks_list'),
    save: (name, address) => inOrder('webhooks_save', { name, address }),
    remove: (id) => inOrder('webhooks_remove', { id })
  },
  files: {
    importMacros: () => call('files_import'),
    exportMacros: (macros) => call('files_export', { macros }),
    saveLog: (name, text) => call('files_save_log', { name, text }),
    pickFolder: () => call('files_pick_folder'),
    pickApp: () => call('files_pick_app')
  },
  screen: {
    select: (image) => call('screen_select', { image }),
    pick: () => call('screen_pick')
  },
  run: {
    start: (request) => call('run_start', { request }),
    stop: () => call('run_stop'),
    stopTask: (id) => call('run_stop_task', { id }),
    debug: (command) => call('run_debug', { command }),
    setBreakpoints: (ids) => call('run_breakpoints', { ids }),
    getActive: () => call('run_active'),
    onEvents: (cb) => onRun.add(cb)
  },
  record: {
    start: () => call('record_start'),
    stop: () => call('record_stop'),
    getState: () => call('record_state'),
    onEvent: (cb) => onRecord.add(cb)
  },
  backend: {
    status: () => call('backend_status', { refresh: false }),
    refresh: () => call('backend_status', { refresh: true })
  },
  onHotkey: (cb) => onHotkey.add(cb)
};

window.monomacro = api;

// This is an app, not a web page.
window.addEventListener('contextmenu', (e) => e.preventDefault());
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (e) => {
    // Files dropped on the window would replace the page.
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
}

declare global {
  interface Window {
    monomacro: MonoMacroApi;
  }
}
