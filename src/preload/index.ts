/**
 * Preload bridge: exposes a typed, minimal API on `window.monomacro`.
 * The renderer never gets direct access to Node or Electron modules.
 */
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC,
  type ActiveRunInfo,
  type AppInfo,
  type AppSettings,
  type BackendStatus,
  type DebugCommand,
  type ExportResult,
  type HotkeyEvent,
  type ImportResult,
  type MonoMacroApi,
  type RecordStartResult,
  type RecordState,
  type RecordStreamEvent,
  type RecoveryInfo,
  type RunRequest,
  type RunStartResult,
  type RunStreamEvent,
  type ThemeMode,
  type Unsubscribe
} from '@shared/api';
import type { Folder, Macro } from '@core/types';
import type { NewMacroInput } from '@core/factory';

function cleanError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  return new Error(cleaned || 'The operation failed.');
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T;
  } catch (err) {
    throw cleanError(err);
  }
}

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => {
    try {
      cb(payload);
    } catch (err) {
      console.error(`[monomacro] listener for ${channel} failed:`, err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: MonoMacroApi = {
  app: {
    getInfo: () => invoke<AppInfo>(IPC.appInfo),
    setTitleBar: (theme: ThemeMode) => invoke<void>(IPC.appTitleBar, theme),
    onFlushRequest: (cb: () => void) => subscribe<void>(IPC.appFlushRequest, () => cb()),
    flushDone: () => ipcRenderer.send(IPC.appFlushDone)
  },
  macros: {
    list: () => invoke<Macro[]>(IPC.macrosList),
    get: (id: string) => invoke<Macro | null>(IPC.macrosGet, id),
    save: (macro: Macro) => invoke<Macro>(IPC.macrosSave, macro),
    create: (input: NewMacroInput) => invoke<Macro>(IPC.macrosCreate, input),
    remove: (id: string) => invoke<void>(IPC.macrosRemove, id),
    duplicate: (id: string) => invoke<Macro | null>(IPC.macrosDuplicate, id)
  },
  folders: {
    list: () => invoke<Folder[]>(IPC.foldersList),
    add: (name: string) => invoke<Folder[]>(IPC.foldersAdd, name),
    rename: (id: string, name: string) => invoke<Folder[]>(IPC.foldersRename, id, name),
    remove: (id: string) => invoke<Folder[]>(IPC.foldersRemove, id)
  },
  recovery: {
    get: () => invoke<RecoveryInfo | null>(IPC.recoveryGet),
    write: (macro: Macro) => invoke<void>(IPC.recoveryWrite, macro),
    clear: () => invoke<void>(IPC.recoveryClear)
  },
  settings: {
    get: () => invoke<AppSettings>(IPC.settingsGet),
    update: (patch: Partial<AppSettings>) => invoke<AppSettings>(IPC.settingsUpdate, patch)
  },
  files: {
    importMacros: () => invoke<ImportResult>(IPC.filesImport),
    exportMacros: (macros: Macro[]) => invoke<ExportResult>(IPC.filesExport, macros),
    saveLog: (suggestedName: string, text: string) => invoke<ExportResult>(IPC.filesSaveLog, suggestedName, text)
  },
  run: {
    start: (req: RunRequest) => invoke<RunStartResult>(IPC.runStart, req),
    stop: () => invoke<void>(IPC.runStop),
    debug: (command: DebugCommand) => invoke<void>(IPC.runDebug, command),
    setBreakpoints: (ids: string[]) => invoke<void>(IPC.runBreakpoints, ids),
    getActive: () => invoke<ActiveRunInfo | null>(IPC.runActive),
    onEvent: (cb: (e: RunStreamEvent) => void) => subscribe<RunStreamEvent>(IPC.runEvent, cb)
  },
  record: {
    start: () => invoke<RecordStartResult>(IPC.recordStart),
    stop: () => invoke<void>(IPC.recordStop),
    getState: () => invoke<RecordState>(IPC.recordState),
    onEvent: (cb: (e: RecordStreamEvent) => void) => subscribe<RecordStreamEvent>(IPC.recordEvent, cb)
  },
  backend: {
    status: () => invoke<BackendStatus>(IPC.backendStatus),
    refresh: () => invoke<BackendStatus>(IPC.backendRefresh)
  },
  onHotkey: (cb: (e: HotkeyEvent) => void) => subscribe<HotkeyEvent>(IPC.hotkey, cb)
};

contextBridge.exposeInMainWorld('monomacro', api);
