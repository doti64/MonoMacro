/**
 * Contract between the Electron main process, the preload bridge and the
 * renderer. Keep this file free of Node / Electron / DOM imports.
 */
import type { NewMacroInput } from '@core/factory';
import type { PauseInfo, ResumeCommand } from '@core/engine/debugger';
import type { RunResult } from '@core/engine/engine';
import type { RecordedStep } from '@core/recorder';
import type { Folder, LogLevel, Macro, Vec2 } from '@core/types';

export type ThemeMode = 'dark' | 'light';

export interface AppSettings {
  theme: ThemeMode;
  /** Accent colour as `#rrggbb`. */
  accent: string;
  /** Canvas grid size in world units (Advanced mode). */
  gridSize: number;
  snapToGrid: boolean;
  showGrid: boolean;
  showMinimap: boolean;
  /** Ask for confirmation before deleting macros, steps and other destructive actions. */
  confirmDelete: boolean;
  /** Most recently opened macro ids (newest first). */
  recentIds: string[];
}

export const ACCENT_PRESETS = ['#2ee6a6', '#4f8cff', '#b78cff', '#ffb020', '#ff5d73', '#22b8cf', '#f06595', '#94a3b8'];

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  accent: '#2ee6a6',
  gridSize: 20,
  snapToGrid: true,
  showGrid: true,
  showMinimap: true,
  confirmDelete: true,
  recentIds: []
};

export type RunMode = 'real' | 'dry';
export type RunSource = 'editor' | 'home' | 'hotkey';

export interface RunRequest {
  macroId: string;
  /** Live editor copy. When omitted the stored macro is loaded. */
  macro?: Macro;
  mode: RunMode;
  source: RunSource;
  debug?: {
    /** Step ids to pause at. */
    breakpoints: string[];
    /** Pause before the first step. */
    pauseAtStart?: boolean;
  };
}

/** A run that is held before a step. */
export interface PausedState extends PauseInfo {
  /** Run time so far, pauses excluded. */
  elapsedMs: number;
  /** Cursor position (simulated in dry runs). null until it is known. */
  cursor: Vec2 | null;
}

export type DebugCommand = ResumeCommand | { type: 'pause' };

export interface ActiveRunInfo {
  runId: string;
  macroId: string;
  macroName: string;
  mode: RunMode;
  source: RunSource;
  startedAt: number;
}

export type RunStreamEvent =
  | ({ type: 'started' } & ActiveRunInfo)
  | { type: 'node'; runId: string; nodeId: string; phase: 'enter' | 'exit' }
  | { type: 'log'; runId: string; level: LogLevel; message: string; nodeId?: string; elapsedMs: number }
  /** Sent when a run pauses, and again once the cursor position is known. */
  | { type: 'paused'; runId: string; state: PausedState }
  /** `pausedMs` is the total time the run has spent paused. */
  | { type: 'resumed'; runId: string; stepping: boolean; pausedMs: number }
  | {
      type: 'finished';
      runId: string;
      macroId: string;
      macroName: string;
      mode: RunMode;
      source: RunSource;
      result: RunResult;
    };

export type RecordBackend = 'hooks' | 'unavailable';

export interface RecordState {
  active: boolean;
  sessionId: string | null;
  backend: RecordBackend;
  message?: string;
}

export type RecordStreamEvent =
  | { type: 'state'; state: RecordState }
  | { type: 'steps'; sessionId: string; steps: RecordedStep[] };

export interface BackendStatus {
  input: { ok: boolean; detail: string };
  screen: { ok: boolean; detail: string };
  recorder: { ok: boolean; detail: string };
}

export interface RecoveryInfo {
  macroId: string;
  savedAt: string;
  draft: Macro;
  saved: Macro | null;
}

export interface ImportResult {
  canceled: boolean;
  macros: Macro[];
  warnings: string[];
  errors: string[];
}

export interface ExportResult {
  canceled: boolean;
  paths: string[];
  error?: string;
}

export interface HotkeyEvent {
  action: 'stop' | 'run' | 'pause' | 'step' | 'step-over';
}

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  dataDir: string;
}

export interface RecordStartResult {
  ok: boolean;
  error?: string;
  state: RecordState;
}

export interface RunStartResult {
  ok: boolean;
  runId?: string;
  error?: string;
}

export type Unsubscribe = () => void;

export interface MonoMacroApi {
  app: {
    getInfo(): Promise<AppInfo>;
    setTitleBar(theme: ThemeMode): Promise<void>;
    /** Main process asks the renderer to flush pending saves before the window closes. */
    onFlushRequest(cb: () => void): Unsubscribe;
    flushDone(): void;
  };
  macros: {
    list(): Promise<Macro[]>;
    get(id: string): Promise<Macro | null>;
    save(macro: Macro): Promise<Macro>;
    create(input: NewMacroInput): Promise<Macro>;
    remove(id: string): Promise<void>;
    duplicate(id: string): Promise<Macro | null>;
  };
  folders: {
    list(): Promise<Folder[]>;
    add(name: string): Promise<Folder[]>;
    rename(id: string, name: string): Promise<Folder[]>;
    remove(id: string): Promise<Folder[]>;
  };
  recovery: {
    get(): Promise<RecoveryInfo | null>;
    write(macro: Macro): Promise<void>;
    clear(): Promise<void>;
  };
  settings: {
    get(): Promise<AppSettings>;
    update(patch: Partial<AppSettings>): Promise<AppSettings>;
  };
  files: {
    importMacros(): Promise<ImportResult>;
    /** One macro → save-file dialog; several macros → pick a folder and write one file per macro. */
    exportMacros(macros: Macro[]): Promise<ExportResult>;
    /** Asks where to save a run log and writes it as a UTF-8 text file. */
    saveLog(suggestedName: string, text: string): Promise<ExportResult>;
  };
  run: {
    start(req: RunRequest): Promise<RunStartResult>;
    stop(): Promise<void>;
    /** Pauses, continues or steps the active run. */
    debug(command: DebugCommand): Promise<void>;
    /** Replaces the breakpoints of the active run. */
    setBreakpoints(ids: string[]): Promise<void>;
    getActive(): Promise<ActiveRunInfo | null>;
    onEvent(cb: (e: RunStreamEvent) => void): Unsubscribe;
  };
  record: {
    start(): Promise<RecordStartResult>;
    /** Stops recording; buffered gestures from the last ~350 ms (the Stop click) are dropped. */
    stop(): Promise<void>;
    getState(): Promise<RecordState>;
    onEvent(cb: (e: RecordStreamEvent) => void): Unsubscribe;
  };
  backend: {
    status(): Promise<BackendStatus>;
    refresh(): Promise<BackendStatus>;
  };
  onHotkey(cb: (e: HotkeyEvent) => void): Unsubscribe;
}

/** IPC channel names. */
export const IPC = {
  appInfo: 'app:info',
  appTitleBar: 'app:titlebar',
  appFlushRequest: 'app:flush-request',
  appFlushDone: 'app:flush-done',
  macrosList: 'macros:list',
  macrosGet: 'macros:get',
  macrosSave: 'macros:save',
  macrosCreate: 'macros:create',
  macrosRemove: 'macros:remove',
  macrosDuplicate: 'macros:duplicate',
  foldersList: 'folders:list',
  foldersAdd: 'folders:add',
  foldersRename: 'folders:rename',
  foldersRemove: 'folders:remove',
  recoveryGet: 'recovery:get',
  recoveryWrite: 'recovery:write',
  recoveryClear: 'recovery:clear',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  filesImport: 'files:import',
  filesExport: 'files:export',
  filesSaveLog: 'files:save-log',
  runStart: 'run:start',
  runStop: 'run:stop',
  runDebug: 'run:debug',
  runBreakpoints: 'run:breakpoints',
  runActive: 'run:active',
  runEvent: 'run:event',
  recordStart: 'record:start',
  recordStop: 'record:stop',
  recordState: 'record:state',
  recordEvent: 'record:event',
  backendStatus: 'backend:status',
  backendRefresh: 'backend:refresh',
  hotkey: 'app:hotkey'
} as const;
