/**
 * Global application state: library data, folders, settings, dialogs, toasts.
 * All persistence goes through the bridge (`window.monomacro`, see bridge.ts).
 */
import { create } from 'zustand';
import type { Folder, Macro } from '@core/types';
import type { NewMacroInput } from '@core/factory';
import { DEFAULT_SETTINGS, type AppInfo, type AppSettings, type BackendStatus, type RecoveryInfo, type WebhookInfo } from '@shared/api';
import { applyTheme } from '../utils/theme';

const api = window.monomacro;

export type ToastKind = 'info' | 'success' | 'error' | 'warn';

export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Enter cancels instead of confirming. */
  focusCancel?: boolean;
  onConfirm: () => void | Promise<void>;
}

export interface PromptRequest {
  title: string;
  message?: string;
  label?: string;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
  maxLength?: number;
  validate?: (value: string) => string | null;
  onSubmit: (value: string) => void | Promise<void>;
}

export type Screen = { name: 'home' } | { name: 'editor'; macroId: string };

interface AppState {
  booting: boolean;
  ready: boolean;
  bootError: string | null;
  macros: Macro[];
  folders: Folder[];
  settings: AppSettings;
  webhooks: WebhookInfo[];
  info: AppInfo | null;
  backend: BackendStatus | null;
  backendLoading: boolean;
  screen: Screen;
  recovery: RecoveryInfo | null;
  /** Draft handed to the editor when the user clicks "Restore". */
  pendingRestore: Macro | null;
  toasts: Toast[];
  confirm: ConfirmRequest | null;
  prompt: PromptRequest | null;
  settingsOpen: boolean;
  helpOpen: boolean;

  bootstrap: () => Promise<void>;
  refreshMacros: () => Promise<void>;
  refreshBackend: (force?: boolean) => Promise<void>;
  refreshWebhooks: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  openEditor: (id: string) => void;
  goHome: () => void;
  takePendingRestore: (id: string) => Macro | null;
  restoreRecovery: () => void;
  discardRecovery: () => Promise<void>;
  clearRecoveryIfFor: (macroId: string) => void;

  upsertMacro: (macro: Macro) => void;
  toggleFavorite: (id: string) => Promise<void>;
  duplicateMacro: (id: string) => Promise<Macro | null>;
  deleteMacro: (id: string) => Promise<boolean>;
  createMacro: (input: NewMacroInput) => Promise<Macro | null>;
  exportMacros: (macros: Macro[]) => Promise<void>;
  importMacros: () => Promise<Macro[]>;

  addFolder: () => void;
  renameFolder: (folder: Folder) => void;
  removeFolder: (folder: Folder) => void;

  openSettings: (open: boolean) => void;
  openHelp: (open: boolean) => void;
  setConfirm: (req: ConfirmRequest | null) => void;
  setPrompt: (req: PromptRequest | null) => void;

  pushToast: (kind: ToastKind, title: string, message?: string) => number;
  dismissToast: (id: number) => void;
}

let toastSeq = 0;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const useAppStore = create<AppState>((set, get) => ({
  booting: true,
  ready: false,
  bootError: null,
  macros: [],
  folders: [],
  settings: DEFAULT_SETTINGS,
  webhooks: [],
  info: null,
  backend: null,
  backendLoading: false,
  screen: { name: 'home' },
  recovery: null,
  pendingRestore: null,
  toasts: [],
  confirm: null,
  prompt: null,
  settingsOpen: false,
  helpOpen: false,

  async bootstrap() {
    set({ booting: true, bootError: null });
    try {
      const [settings, info, macros, folders, recovery] = await Promise.all([
        api.settings.get(),
        api.app.getInfo(),
        api.macros.list(),
        api.folders.list(),
        api.recovery.get()
      ]);
      applyTheme(settings);
      void api.app.setTitleBar(settings.theme).catch(() => undefined);
      set({
        settings,
        info,
        macros,
        folders,
        recovery: recovery && recovery.saved ? recovery : null,
        booting: false,
        ready: true
      });
      void get().refreshBackend();
      void get().refreshWebhooks().catch(() => undefined);
    } catch (err) {
      set({ booting: false, bootError: errorMessage(err) });
    }
  },

  async refreshMacros() {
    try {
      const [macros, folders] = await Promise.all([api.macros.list(), api.folders.list()]);
      set({ macros, folders });
    } catch (err) {
      get().pushToast('error', 'Could not refresh the library', errorMessage(err));
    }
  },

  async refreshWebhooks() {
    set({ webhooks: await api.webhooks.list() });
  },

  async refreshBackend(force = false) {
    set({ backendLoading: true });
    try {
      const backend = force ? await api.backend.refresh() : await api.backend.status();
      set({ backend, backendLoading: false });
    } catch (err) {
      const detail = errorMessage(err);
      set({
        backendLoading: false,
        backend: {
          input: { ok: false, detail },
          screen: { ok: false, detail: 'Unavailable.' },
          recorder: { ok: false, detail: 'Unavailable.' }
        }
      });
    }
  },

  async updateSettings(patch) {
    const previous = get().settings;
    const optimistic = { ...previous, ...patch };
    if (patch.theme !== undefined || patch.accent !== undefined) {
      applyTheme(optimistic);
      void api.app.setTitleBar(optimistic.theme).catch(() => undefined);
    }
    set({ settings: optimistic });
    try {
      const saved = await api.settings.update(patch);
      applyTheme(saved);
      set({ settings: saved });
    } catch (err) {
      applyTheme(previous);
      set({ settings: previous });
      get().pushToast('error', 'Could not save settings', errorMessage(err));
    }
  },

  openEditor(id) {
    const { settings, screen } = get();
    const recentIds = [id, ...settings.recentIds.filter((x) => x !== id)].slice(0, 12);
    set({ screen: { name: 'editor', macroId: id }, settings: { ...settings, recentIds } });
    if (recentIds.join('|') !== settings.recentIds.join('|')) {
      void api.settings.update({ recentIds }).catch(() => undefined);
    }
    if (screen.name === 'editor' && screen.macroId === id) return;
  },

  goHome() {
    set({ screen: { name: 'home' } });
    void get().refreshMacros();
    void api.settings.get().then((settings) => set({ settings })).catch(() => undefined);
  },

  takePendingRestore(id) {
    const pending = get().pendingRestore;
    if (pending && pending.id === id) {
      set({ pendingRestore: null });
      return pending;
    }
    return null;
  },

  restoreRecovery() {
    const rec = get().recovery;
    if (!rec || !rec.saved) {
      set({ recovery: null });
      return;
    }
    set({ pendingRestore: rec.draft, recovery: null });
    get().openEditor(rec.macroId);
  },

  async discardRecovery() {
    try {
      await api.recovery.clear();
    } catch (err) {
      get().pushToast('error', 'Could not discard the draft', errorMessage(err));
      return;
    }
    set({ recovery: null, pendingRestore: null });
    get().pushToast('info', 'Draft discarded');
  },

  clearRecoveryIfFor(macroId) {
    const rec = get().recovery;
    if (rec && rec.macroId === macroId) set({ recovery: null });
  },

  upsertMacro(macro) {
    set((state) => {
      const exists = state.macros.some((m) => m.id === macro.id);
      return { macros: exists ? state.macros.map((m) => (m.id === macro.id ? macro : m)) : [macro, ...state.macros] };
    });
  },

  async toggleFavorite(id) {
    const macro = get().macros.find((m) => m.id === id);
    if (!macro) return;
    const optimistic = { ...macro, favorite: !macro.favorite };
    set((state) => ({ macros: state.macros.map((m) => (m.id === id ? optimistic : m)) }));
    try {
      const saved = await api.macros.save(optimistic);
      get().upsertMacro(saved);
    } catch (err) {
      set((state) => ({ macros: state.macros.map((m) => (m.id === id ? macro : m)) }));
      get().pushToast('error', 'Could not update favorite', errorMessage(err));
    }
  },

  async duplicateMacro(id) {
    try {
      const copy = await api.macros.duplicate(id);
      if (!copy) {
        get().pushToast('error', 'Could not duplicate macro', 'The macro no longer exists.');
        return null;
      }
      get().upsertMacro(copy);
      get().pushToast('success', 'Macro duplicated', `Created "${copy.name}".`);
      return copy;
    } catch (err) {
      get().pushToast('error', 'Could not duplicate macro', errorMessage(err));
      return null;
    }
  },

  async deleteMacro(id) {
    const macro = get().macros.find((m) => m.id === id);
    try {
      await api.macros.remove(id);
      set((state) => ({ macros: state.macros.filter((m) => m.id !== id) }));
      if (get().recovery?.macroId === id) set({ recovery: null });
      void api.settings.get().then((settings) => set({ settings })).catch(() => undefined);
      get().pushToast('info', 'Macro deleted', macro ? `"${macro.name}" was removed.` : undefined);
      return true;
    } catch (err) {
      get().pushToast('error', 'Could not delete macro', errorMessage(err));
      return false;
    }
  },

  async createMacro(input) {
    try {
      const macro = await api.macros.create(input);
      set((state) => ({ macros: [macro, ...state.macros.filter((m) => m.id !== macro.id)] }));
      return macro;
    } catch (err) {
      get().pushToast('error', 'Could not create macro', errorMessage(err));
      return null;
    }
  },

  async exportMacros(list) {
    if (list.length === 0) return;
    try {
      const res = await api.files.exportMacros(list);
      if (res.canceled) return;
      if (res.error) {
        get().pushToast('error', 'Export incomplete', res.error);
        return;
      }
      if (res.paths.length === 1) {
        get().pushToast('success', 'Macro exported', res.paths[0]);
      } else {
        get().pushToast('success', `${res.paths.length} macros exported`, `Saved to ${res.paths[0]?.replace(/[\\/][^\\/]+$/, '') ?? 'the selected folder'}.`);
      }
    } catch (err) {
      get().pushToast('error', 'Export failed', errorMessage(err));
    }
  },

  async importMacros() {
    try {
      const res = await api.files.importMacros();
      if (res.canceled) return [];
      await get().refreshMacros();
      if (res.macros.length > 0) {
        const extra = [res.warnings.length > 0 ? `${res.warnings.length} warning(s)` : '', res.errors.length > 0 ? `${res.errors.length} file(s) failed` : '']
          .filter(Boolean)
          .join(' · ');
        get().pushToast('success', `Imported ${res.macros.length} macro${res.macros.length === 1 ? '' : 's'}`, extra || undefined);
      }
      for (const e of res.errors.slice(0, 3)) get().pushToast('error', 'Import failed', e);
      if (res.macros.length === 0 && res.errors.length === 0) get().pushToast('info', 'Nothing was imported', res.warnings[0]);
      return res.macros;
    } catch (err) {
      get().pushToast('error', 'Import failed', errorMessage(err));
      return [];
    }
  },

  addFolder() {
    get().setPrompt({
      title: 'New folder',
      message: 'Folders keep related macros together. You can rename or remove them at any time.',
      label: 'Folder name',
      placeholder: 'e.g. Farming routes',
      confirmLabel: 'Create folder',
      maxLength: 60,
      validate: (value) => {
        const clean = value.trim();
        if (!clean) return 'Enter a folder name.';
        if (get().folders.some((f) => f.name.toLowerCase() === clean.toLowerCase())) return 'A folder with this name already exists.';
        return null;
      },
      onSubmit: async (value) => {
        const folders = await api.folders.add(value.trim());
        set({ folders });
        get().pushToast('success', 'Folder created', value.trim());
      }
    });
  },

  renameFolder(folder) {
    get().setPrompt({
      title: 'Rename folder',
      label: 'Folder name',
      initial: folder.name,
      confirmLabel: 'Save name',
      maxLength: 60,
      validate: (value) => {
        const clean = value.trim();
        if (!clean) return 'Enter a folder name.';
        if (get().folders.some((f) => f.id !== folder.id && f.name.toLowerCase() === clean.toLowerCase())) return 'A folder with this name already exists.';
        return null;
      },
      onSubmit: async (value) => {
        const folders = await api.folders.rename(folder.id, value.trim());
        set({ folders });
        get().pushToast('success', 'Folder renamed', value.trim());
      }
    });
  },

  removeFolder(folder) {
    const count = get().macros.filter((m) => m.folderId === folder.id).length;
    get().setConfirm({
      title: `Remove folder "${folder.name}"?`,
      message: count > 0 ? `${count} macro${count === 1 ? '' : 's'} inside will be kept and moved to Unfiled.` : 'The folder is empty and will be removed.',
      confirmLabel: 'Remove folder',
      danger: true,
      onConfirm: async () => {
        const folders = await api.folders.remove(folder.id);
        set({ folders });
        await get().refreshMacros();
        get().pushToast('info', 'Folder removed', folder.name);
      }
    });
  },

  openSettings(open) {
    set({ settingsOpen: open });
  },

  openHelp(open) {
    set({ helpOpen: open });
  },

  setConfirm(req) {
    set({ confirm: req });
  },

  setPrompt(req) {
    set({ prompt: req });
  },

  pushToast(kind, title, message) {
    const id = ++toastSeq;
    set((state) => ({ toasts: [...state.toasts.slice(-4), { id, kind, title, message }] }));
    const ttl = kind === 'error' ? 7000 : 4200;
    window.setTimeout(() => get().dismissToast(id), ttl);
    return id;
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
  }
}));

/* -------------------------------------------------------------------------- */
/* Helper functions usable outside React components                           */
/* -------------------------------------------------------------------------- */

export function toast(kind: ToastKind, title: string, message?: string): number {
  return useAppStore.getState().pushToast(kind, title, message);
}

export function toastError(title: string, err: unknown): void {
  useAppStore.getState().pushToast('error', title, errorMessage(err));
}

/**
 * Runs a destructive action. When `deleteOperation` is true and the user has
 * turned off delete confirmations in Settings, the action runs immediately.
 */
export function confirmAction(req: ConfirmRequest, deleteOperation = false): void {
  const state = useAppStore.getState();
  if (deleteOperation && !state.settings.confirmDelete) {
    void Promise.resolve()
      .then(() => req.onConfirm())
      .catch((err) => state.pushToast('error', 'Operation failed', errorMessage(err)));
    return;
  }
  state.setConfirm(req);
}

export { errorMessage };
