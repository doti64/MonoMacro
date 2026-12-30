/**
 * MonoMacro — Electron main process entry.
 */
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, shell, type OpenDialogOptions, type SaveDialogOptions } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { APP_NAME, APP_VERSION, type Macro } from '@core/types';
import { registerBuiltinActions } from '@core/actions';
import { serializeMacroFile, safeFileName } from '@core/io';
import {
  IPC,
  type AppInfo,
  type AppSettings,
  type BackendStatus,
  type DebugCommand,
  type ExportResult,
  type HotkeyEvent,
  type ImportResult,
  type RunRequest,
  type RunStreamEvent,
  type RecordStreamEvent,
  type ThemeMode
} from '@shared/api';
import inputScriptSource from './backend/windowsInput.ps1?raw';
import recorderScriptSource from './backend/windowsRecorder.ps1?raw';
import { RecorderProcess, writeHelperScript } from './backend/helper';
import { WindowsInputBridge } from './backend/windowsBridge';
import { RecordController } from './recordController';
import { RunController, type DebugHotkeys } from './runController';
import { Store } from './store';

registerBuiltinActions();

/* -------------------------------------------------------------------------- */
/* Paths & single instance                                                    */
/* -------------------------------------------------------------------------- */

const customDataDir = process.env.MONOMACRO_DATA_DIR ? resolve(process.env.MONOMACRO_DATA_DIR) : null;
// Keep the Chromium profile next to the custom data folder when overridden
// (e2e tests / portable setups) so the real user profile is never touched.
if (customDataDir) app.setPath('userData', join(customDataDir, '..', '_chromium-profile'));

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const dataDir = customDataDir ?? join(app.getPath('userData'), 'data');
const helperDir = join(dataDir, 'helpers');
const inputScriptPath = join(helperDir, 'windowsInput.ps1');
const recorderScriptPath = join(helperDir, 'windowsRecorder.ps1');

const store = new Store({ dataDir });
let mainWindow: BrowserWindow | null = null;
let bridge: WindowsInputBridge | null = null;
let runController: RunController | null = null;
let recordController: RecordController | null = null;

const TITLEBAR_COLORS: Record<ThemeMode, { color: string; symbolColor: string; background: string }> = {
  // Keep in sync with --bg-2 in src/renderer/src/styles/base.css so the native
  // window-controls overlay blends into the title bar in both themes.
  dark: { color: '#0e1219', symbolColor: '#aab6c6', background: '#0e1219' },
  light: { color: '#eff2f6', symbolColor: '#3f4c5e', background: '#eff2f6' }
};

/* -------------------------------------------------------------------------- */
/* Event forwarding                                                           */
/* -------------------------------------------------------------------------- */

function sendRunEvent(event: RunStreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.runEvent, event);
}

function sendRecordEvent(event: RecordStreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.recordEvent, event);
}

function sendHotkey(event: HotkeyEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.hotkey, event);
}

/** Registers / releases the debugger hotkeys that only exist while a run needs them. */
function syncDebugHotkeys(keys: DebugHotkeys): void {
  const apply = (accel: string, action: HotkeyEvent['action'], on: boolean): void => {
    if (globalShortcut.isRegistered(accel) === on) return;
    try {
      if (on) globalShortcut.register(accel, () => sendHotkey({ action }));
      else globalShortcut.unregister(accel);
    } catch (err) {
      console.error(`[monomacro] Could not update ${accel}:`, err);
    }
  };
  apply('F7', 'pause', keys.pause);
  apply('F10', 'step', keys.step);
  apply('Shift+F10', 'step-over', keys.step);
}

/* -------------------------------------------------------------------------- */
/* Backend status                                                             */
/* -------------------------------------------------------------------------- */

let cachedStatus: BackendStatus | null = null;

async function computeBackendStatus(force: boolean): Promise<BackendStatus> {
  if (cachedStatus && !force) return cachedStatus;
  const result: BackendStatus = {
    input: { ok: false, detail: 'Checking…' },
    screen: { ok: false, detail: 'Checking…' },
    recorder: { ok: false, detail: 'Checking…' }
  };
  if (!bridge) {
    return {
      input: { ok: false, detail: 'Not initialised.' },
      screen: { ok: false, detail: 'Not initialised.' },
      recorder: { ok: false, detail: 'Not initialised.' }
    };
  }
  try {
    await bridge.ensureReady();
    result.input = { ok: true, detail: 'SendInput helper ready — real mouse & keyboard input available.' };
    try {
      const px = await bridge.getPixel(0, 0);
      result.screen = { ok: true, detail: `Screen pixel reads ready (top-left pixel is rgb ${px.r}, ${px.g}, ${px.b}).` };
    } catch (err) {
      result.screen = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    result.input = { ok: false, detail };
    result.screen = { ok: false, detail: 'Unavailable while the input helper cannot start.' };
  }
  // Probe the recorder helper by starting it once and shutting it down.
  const probe = new RecorderProcess(recorderScriptPath);
  if (!existsSync(recorderScriptPath)) {
    result.recorder = { ok: false, detail: 'Recorder helper script is missing.' };
  } else {
    try {
      await probe.start();
      probe.kill();
      result.recorder = { ok: true, detail: 'Global input hooks ready — recording is available.' };
    } catch (err) {
      probe.kill();
      result.recorder = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
  cachedStatus = result;
  return result;
}

async function showOpen(options: OpenDialogOptions) {
  return mainWindow ? dialog.showOpenDialog(mainWindow, options) : dialog.showOpenDialog(options);
}

async function showSave(options: SaveDialogOptions) {
  return mainWindow ? dialog.showSaveDialog(mainWindow, options) : dialog.showSaveDialog(options);
}

/* -------------------------------------------------------------------------- */
/* Window                                                                     */
/* -------------------------------------------------------------------------- */

function applyTitleBar(theme: ThemeMode): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const colors = TITLEBAR_COLORS[theme] ?? TITLEBAR_COLORS.dark;
  try {
    mainWindow.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor, height: 36 });
    mainWindow.setBackgroundColor(colors.background);
  } catch {
    /* ignore on platforms without overlay support */
  }
}

function createWindow(): void {
  const settings = store.getSettings();
  const colors = TITLEBAR_COLORS[settings.theme] ?? TITLEBAR_COLORS.dark;

  mainWindow = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1180,
    minHeight: 700,
    show: false,
    backgroundColor: colors.background,
    title: APP_NAME,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: colors.color, symbolColor: colors.symbolColor, height: 36 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // Allow reload / devtools only while developing.
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!devUrl) return;
    if (input.type === 'keyDown' && input.key === 'F12') {
      mainWindow?.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  /* ---- Close handshake: let the renderer flush pending edits ---- */
  let allowClose = false;
  let closeTimer: NodeJS.Timeout | null = null;
  mainWindow.on('close', (event) => {
    if (allowClose) return;
    if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
    event.preventDefault();
    mainWindow.webContents.send(IPC.appFlushRequest);
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      allowClose = true;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    }, 1600);
  });
  ipcMain.on(IPC.appFlushDone, () => {
    if (allowClose) return;
    allowClose = true;
    if (closeTimer) clearTimeout(closeTimer);
    // Give the final save IPC calls a beat to reach the store before closing.
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    }, 60);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Stop running macros / recording when the window goes away.
  mainWindow.on('closed', () => {
    runController?.stop();
    recordController?.stop();
  });

  if (devUrl) void mainWindow.loadURL(devUrl);
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
}

/* -------------------------------------------------------------------------- */
/* IPC                                                                        */
/* -------------------------------------------------------------------------- */

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, (): AppInfo => ({
    name: APP_NAME,
    version: APP_VERSION,
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    dataDir
  }));

  ipcMain.handle(IPC.appTitleBar, (_e, theme: ThemeMode) => {
    applyTitleBar(theme === 'light' ? 'light' : 'dark');
  });

  /* ---- Macros ---- */
  ipcMain.handle(IPC.macrosList, () => store.listMacros());
  ipcMain.handle(IPC.macrosGet, (_e, id: string) => store.getMacro(String(id)));
  ipcMain.handle(IPC.macrosSave, (_e, macro: Macro) => {
    if (!macro || typeof macro.id !== 'string') throw new Error('Invalid macro.');
    return store.saveMacro(macro);
  });
  ipcMain.handle(IPC.macrosCreate, (_e, input) => store.createMacro(input ?? {}));
  ipcMain.handle(IPC.macrosRemove, (_e, id: string) => {
    store.deleteMacro(String(id));
  });
  ipcMain.handle(IPC.macrosDuplicate, (_e, id: string) => store.duplicateMacro(String(id)));

  /* ---- Folders ---- */
  ipcMain.handle(IPC.foldersList, () => store.listFolders());
  ipcMain.handle(IPC.foldersAdd, (_e, name: string) => store.addFolder(String(name ?? '')));
  ipcMain.handle(IPC.foldersRename, (_e, id: string, name: string) => store.renameFolder(String(id), String(name ?? '')));
  ipcMain.handle(IPC.foldersRemove, (_e, id: string) => store.removeFolder(String(id)));

  /* ---- Recovery ---- */
  ipcMain.handle(IPC.recoveryGet, () => store.getRecovery());
  ipcMain.handle(IPC.recoveryWrite, (_e, macro: Macro) => {
    if (macro && typeof macro.id === 'string' && Array.isArray(macro.actions)) store.writeRecovery(macro);
  });
  ipcMain.handle(IPC.recoveryClear, () => store.clearRecovery());

  /* ---- Settings ---- */
  ipcMain.handle(IPC.settingsGet, () => store.getSettings());
  ipcMain.handle(IPC.settingsUpdate, (_e, patch: Partial<AppSettings>) => store.updateSettings(patch ?? {}));

  /* ---- Import / export ---- */
  ipcMain.handle(IPC.filesImport, async (): Promise<ImportResult> => {
    const res = await showOpen({
      title: 'Import macros',
      buttonLabel: 'Import',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'MonoMacro macros', extensions: ['mmacro', 'json'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true, macros: [], warnings: [], errors: [] };
    const files: Array<{ name: string; text: string }> = [];
    const errors: string[] = [];
    for (const p of res.filePaths) {
      try {
        files.push({ name: p.split(/[\\/]/).pop() ?? p, text: readFileSync(p, 'utf8') });
      } catch (err) {
        errors.push(`${p.split(/[\\/]/).pop() ?? p}: could not read the file (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
    const imported = store.importFiles(files);
    return { canceled: false, macros: imported.macros, warnings: imported.warnings, errors: [...errors, ...imported.errors] };
  });

  ipcMain.handle(IPC.filesExport, async (_e, macros: Macro[]): Promise<ExportResult> => {
    const list = (Array.isArray(macros) ? macros : []).filter((m) => m && typeof m.name === 'string');
    if (list.length === 0) return { canceled: true, paths: [], error: 'Nothing to export.' };
    if (list.length === 1) {
      const macro = list[0];
      const res = await showSave({
        title: 'Export macro',
        buttonLabel: 'Export',
        defaultPath: join(app.getPath('documents'), `${safeFileName(macro.name)}.mmacro`),
        filters: [{ name: 'MonoMacro macro', extensions: ['mmacro'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true, paths: [] };
      try {
        writeFileSync(res.filePath, serializeMacroFile(macro), 'utf8');
        return { canceled: false, paths: [res.filePath] };
      } catch (err) {
        return { canceled: false, paths: [], error: `Could not write the file: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const res = await showOpen({
      title: `Export ${list.length} macros to folder`,
      buttonLabel: 'Export here',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true, paths: [] };
    const dir = res.filePaths[0];
    const paths: string[] = [];
    const used = new Set<string>();
    try {
      for (const macro of list) {
        const base = safeFileName(macro.name);
        let name = `${base}.mmacro`;
        let n = 2;
        while (used.has(name.toLowerCase()) || existsSync(join(dir, name))) name = `${base} (${n++}).mmacro`;
        used.add(name.toLowerCase());
        const target = join(dir, name);
        writeFileSync(target, serializeMacroFile(macro), 'utf8');
        paths.push(target);
      }
      return { canceled: false, paths };
    } catch (err) {
      return { canceled: false, paths, error: `Could not write all files: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  ipcMain.handle(IPC.filesSaveLog, async (_e, suggestedName: string, text: string): Promise<ExportResult> => {
    if (typeof text !== 'string' || !text) return { canceled: true, paths: [], error: 'The log is empty.' };
    const res = await showSave({
      title: 'Save run log',
      buttonLabel: 'Save',
      defaultPath: join(app.getPath('documents'), `${safeFileName(String(suggestedName ?? ''), 'run log')}.txt`),
      filters: [
        { name: 'Text file', extensions: ['txt'] },
        { name: 'Log file', extensions: ['log'] }
      ]
    });
    if (res.canceled || !res.filePath) return { canceled: true, paths: [] };
    try {
      writeFileSync(res.filePath, text, 'utf8');
      return { canceled: false, paths: [res.filePath] };
    } catch (err) {
      return { canceled: false, paths: [], error: `Could not write the file: ${err instanceof Error ? err.message : String(err)}` };
    }
  });

  /* ---- Run ---- */
  ipcMain.handle(IPC.runStart, (_e, req: RunRequest) => {
    if (!runController) return { ok: false, error: 'The run engine is not ready yet.' };
    return runController.start(req);
  });
  ipcMain.handle(IPC.runStop, () => {
    runController?.stop();
  });
  ipcMain.handle(IPC.runDebug, (_e, command: DebugCommand) => {
    if (command && typeof command.type === 'string') runController?.debug(command);
  });
  ipcMain.handle(IPC.runBreakpoints, (_e, ids: string[]) => {
    if (Array.isArray(ids)) runController?.setBreakpoints(ids);
  });
  ipcMain.handle(IPC.runActive, () => runController?.getActive() ?? null);

  /* ---- Record ---- */
  ipcMain.handle(IPC.recordStart, () => {
    if (!recordController) return { ok: false, error: 'The recorder is not ready yet.', state: { active: false, sessionId: null, backend: 'unavailable' } };
    if (runController?.isRunning()) {
      return { ok: false, error: 'Stop the running macro before recording.', state: recordController.getState() };
    }
    return recordController.start();
  });
  ipcMain.handle(IPC.recordStop, () => {
    recordController?.stop();
  });
  ipcMain.handle(IPC.recordState, () => recordController?.getState() ?? { active: false, sessionId: null, backend: 'unavailable' });

  /* ---- Backend ---- */
  ipcMain.handle(IPC.backendStatus, () => computeBackendStatus(false));
  ipcMain.handle(IPC.backendRefresh, () => computeBackendStatus(true));
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

if (gotLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.monomacro.app');
    Menu.setApplicationMenu(null);

    // Seed / load local storage, then make the PowerShell helpers available.
    store.init();
    try {
      mkdirSync(helperDir, { recursive: true });
      writeHelperScript(inputScriptPath, inputScriptSource);
      writeHelperScript(recorderScriptPath, recorderScriptSource);
    } catch (err) {
      console.error('[monomacro] Could not write helper scripts:', err);
    }

    bridge = new WindowsInputBridge(inputScriptPath);
    runController = new RunController(store, bridge, sendRunEvent, syncDebugHotkeys);
    recordController = new RecordController(recorderScriptPath, sendRecordEvent);

    registerIpc();
    createWindow();

    // Global hotkeys: F8 = stop (run or recording), F9 = run current macro in editor.
    const register = (accel: string, action: HotkeyEvent['action']): void => {
      try {
        globalShortcut.register(accel, () => sendHotkey({ action }));
      } catch (err) {
        console.error(`[monomacro] Could not register ${accel}:`, err);
      }
    };
    register('F8', 'stop');
    register('F9', 'run');

    // Warm up the helper processes in the background so the first run is fast.
    setTimeout(() => {
      void computeBackendStatus(false).catch(() => undefined);
    }, 800);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    recordController?.dispose();
    bridge?.dispose();
  });
}
