/** Contract between the user interface and the app behind it, see `src/bridge.ts`. */
import type { NewMacroInput } from '@core/factory';
import type { Folder, LogLevel, Macro, Vec2 } from '@core/types';
import type { PauseInfo, RecordedStep, ResumeCommand, RunResult } from './engine';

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
  /** Full access to every file, whatever `allowedFolders` says. */
  allowAllFiles: boolean;
  /** Folders that file steps may use. */
  allowedFolders: FolderGrant[];
  /** Sites that network steps may use: `example.com`, `*.example.com`, `host:8080` or `*`. */
  allowedSites: string[];
  /** Whether memory steps work at all. */
  allowMemory: boolean;
  /** Full paths of the applications whose memory macros may read. */
  memoryApps: string[];
}

/** `write` can add files, only `full` can replace, move and delete them. */
/** A Discord webhook without its address. */
export interface WebhookInfo {
  id: string;
  name: string;
}

export interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A pixel that the user clicked. The color is written as #rrggbb. */
export interface PickedPixel {
  x: number;
  y: number;
  color: string;
}

/** What a "Capture screen" step takes a picture of. */
export type CapturedArea = { area: 'full' } | { area: 'monitor'; monitor: number } | ({ area: 'region' } & ScreenBox);

export type FolderAccess = 'read' | 'write' | 'full';

export interface FolderGrant {
  path: string;
  access: FolderAccess;
}

/** The last part of a path. */
export const fileName = (path: string): string => path.split('\\').pop() ?? path;

/** Why a site cannot be added to `allowedSites`, or null. */
export function siteError(site: string): string | null {
  const name = site.trim().toLowerCase();
  if (name === '*' || /^(\*\.)?([^\s/:?#@*[\]\\]+|\[[0-9a-f:.]+\])(:(\d{1,5}|\*))?$/.test(name)) return null;
  return 'Enter only the name of the site, such as example.com or localhost:8080.';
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
  recentIds: [],
  allowAllFiles: false,
  allowedFolders: [],
  allowedSites: [],
  allowMemory: false,
  memoryApps: []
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

export interface ActiveTask {
  id: number;
  name: string;
  paused: boolean;
  nodeId: string | null;
}

export type RunStreamEvent =
  | ({ type: 'started' } & ActiveRunInfo)
  /** Steps that are being executed: that of the main script and those of the running tasks. */
  | { type: 'active'; runId: string; nodeId: string | null; tasks: ActiveTask[] }
  | { type: 'log'; runId: string; level: LogLevel; message: string; nodeId?: string; /** Name of the task; none for the main script. */ task?: string; elapsedMs: number; time: number }
  /** Sent when a run pauses. */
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
  tauri: string;
  /** Version of the WebView2 runtime. */
  webview: string;
  rust: string;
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
    /** The app asks the UI to flush pending saves before the window closes. */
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
  /** Discord webhooks. Addresses can be saved, but never read. */
  webhooks: {
    list(): Promise<WebhookInfo[]>;
    /** A webhook with the same name gets the new address. */
    save(name: string, address: string): Promise<WebhookInfo>;
    remove(id: string): Promise<void>;
  };
  files: {
    importMacros(): Promise<ImportResult>;
    /** One macro → save-file dialog; several macros → pick a folder and write one file per macro. */
    exportMacros(macros: Macro[]): Promise<ExportResult>;
    /** Asks where to save a run log and writes it as a UTF-8 text file. */
    saveLog(suggestedName: string, text: string): Promise<ExportResult>;
    /** Asks for a folder. null if the dialog was cancelled. */
    pickFolder(): Promise<string | null>;
    /** Asks for the .exe file of an application. null if the dialog was cancelled. */
    pickApp(): Promise<string | null>;
  };
  screen: {
    /**
     * Lets the user draw a box on the dimmed screen. It counts from the corner of
     * `image`, or in the coordinates of mouse steps. null if cancelled.
     */
    select(image: CapturedArea | null): Promise<ScreenBox | null>;
    /** Lets the user click a pixel, with a magnifier next to the mouse. null if cancelled. */
    pick(): Promise<PickedPixel | null>;
  };
  run: {
    start(req: RunRequest): Promise<RunStartResult>;
    stop(): Promise<void>;
    /** Stops one task of the active run. */
    stopTask(id: number): Promise<void>;
    /** Pauses, continues or steps the active run. */
    debug(command: DebugCommand): Promise<void>;
    /** Replaces the breakpoints of the active run. */
    setBreakpoints(ids: string[]): Promise<void>;
    getActive(): Promise<ActiveRunInfo | null>;
    /** Events arrive in batches; a macro can produce many per second. */
    onEvents(cb: (events: RunStreamEvent[]) => void): Unsubscribe;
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
