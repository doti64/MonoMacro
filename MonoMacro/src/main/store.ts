/**
 * Local persistence for macros, folders, settings and the autosave/recovery
 * draft. Everything lives under `<userData>/data` (overridable for tests via
 * the MONOMACRO_DATA_DIR environment variable).
 *
 * Files are written atomically (temp file + rename) so a crash mid-write can
 * never corrupt an existing document.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEmptyMacro, createMacroFromTemplate, type NewMacroInput, type TemplateId } from '@core/factory';
import { newId, nowIso } from '@core/ids';
import { parseMacroFile, regenerateMacroId, sanitizeMacro, serializeMacroFile } from '@core/io';
import type { Folder, Macro } from '@core/types';
import { normalizeTag } from '@core/util';
import { DEFAULT_SETTINGS, type AppSettings, type RecoveryInfo } from '@shared/api';

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (err) {
    // Windows can briefly lock the target (antivirus / indexer). Retry once, then clean up.
    try {
      unlinkSync(file);
    } catch {
      /* target may not exist */
    }
    try {
      renameSync(tmp, file);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
}

function readJson(file: string): unknown {
  const text = readFileSync(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** Compares two macros ignoring the volatile `updatedAt` timestamp. */
function sameContent(a: Macro, b: Macro): boolean {
  const strip = (m: Macro): string => JSON.stringify({ ...m, updatedAt: '' });
  return strip(a) === strip(b);
}

export interface StoreOptions {
  dataDir: string;
  /** Set to false to skip seeding the sample macros (used by tests). */
  seed?: boolean;
}

export class Store {
  readonly dataDir: string;
  readonly macrosDir: string;
  private readonly foldersFile: string;
  private readonly settingsFile: string;
  private readonly recoveryFile: string;
  private readonly seedFile: string;
  private readonly seedEnabled: boolean;
  private macros = new Map<string, Macro>();
  private folders: Folder[] = [];
  private settings: AppSettings = { ...DEFAULT_SETTINGS, recentIds: [] };
  private warnings: string[] = [];

  constructor(options: StoreOptions) {
    this.dataDir = options.dataDir;
    this.macrosDir = join(this.dataDir, 'macros');
    this.foldersFile = join(this.dataDir, 'folders.json');
    this.settingsFile = join(this.dataDir, 'settings.json');
    this.recoveryFile = join(this.dataDir, 'recovery', 'autosave.json');
    this.seedFile = join(this.dataDir, '.seeded');
    this.seedEnabled = options.seed !== false;
  }

  init(): void {
    mkdirSync(this.macrosDir, { recursive: true });
    mkdirSync(join(this.dataDir, 'recovery'), { recursive: true });
    this.loadFolders();
    this.loadSettings();
    this.loadMacros();
    if (this.seedEnabled && !existsSync(this.seedFile)) {
      this.seed();
      writeFileSync(this.seedFile, nowIso(), 'utf8');
    }
  }

  /** Non-fatal problems encountered while loading (shown in Help / console). */
  getWarnings(): string[] {
    return [...this.warnings];
  }

  /* ------------------------------------------------------------------ */
  /* Loading                                                             */
  /* ------------------------------------------------------------------ */

  private loadFolders(): void {
    this.folders = [];
    if (!existsSync(this.foldersFile)) return;
    try {
      const raw = readJson(this.foldersFile);
      const list = Array.isArray(raw) ? raw : (raw as { folders?: unknown }).folders;
      if (!Array.isArray(list)) return;
      for (const f of list) {
        if (f && typeof f === 'object' && typeof (f as Folder).id === 'string' && typeof (f as Folder).name === 'string') {
          const folder = f as Folder;
          if (!this.folders.some((x) => x.id === folder.id)) {
            this.folders.push({ id: folder.id, name: folder.name.slice(0, 60), createdAt: folder.createdAt ?? nowIso() });
          }
        }
      }
    } catch (err) {
      this.warnings.push(`folders.json could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private loadSettings(): void {
    this.settings = { ...DEFAULT_SETTINGS, recentIds: [] };
    if (!existsSync(this.settingsFile)) return;
    try {
      const raw = readJson(this.settingsFile) as Partial<AppSettings>;
      this.settings = this.sanitizeSettings(raw);
    } catch (err) {
      this.warnings.push(`settings.json could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sanitizeSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
    const d = DEFAULT_SETTINGS;
    const r = raw ?? {};
    return {
      theme: r.theme === 'light' ? 'light' : 'dark',
      accent: typeof r.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(r.accent) ? r.accent.toLowerCase() : d.accent,
      gridSize: typeof r.gridSize === 'number' && Number.isFinite(r.gridSize) ? Math.min(100, Math.max(8, Math.round(r.gridSize))) : d.gridSize,
      snapToGrid: typeof r.snapToGrid === 'boolean' ? r.snapToGrid : d.snapToGrid,
      showGrid: typeof r.showGrid === 'boolean' ? r.showGrid : d.showGrid,
      showMinimap: typeof r.showMinimap === 'boolean' ? r.showMinimap : d.showMinimap,
      confirmDelete: typeof r.confirmDelete === 'boolean' ? r.confirmDelete : d.confirmDelete,
      recentIds: Array.isArray(r.recentIds) ? r.recentIds.filter((x): x is string => typeof x === 'string').slice(0, 24) : []
    };
  }

  private loadMacros(): void {
    this.macros.clear();
    let files: string[] = [];
    try {
      files = readdirSync(this.macrosDir).filter((f) => f.endsWith('.json'));
    } catch (err) {
      this.warnings.push(`macros folder could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const file of files) {
      const full = join(this.macrosDir, file);
      try {
        const { macro, warnings } = sanitizeMacro(readJson(full));
        // The file name is the source of truth for the storage id.
        const expected = `${file.slice(0, -5)}`;
        const fixed: Macro = { ...macro, id: expected };
        if (warnings.length > 0) this.warnings.push(`${file}: ${warnings.join(' ')}`);
        this.macros.set(fixed.id, fixed);
      } catch (err) {
        this.warnings.push(`${file} could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Seeding                                                             */
  /* ------------------------------------------------------------------ */

  private seed(): void {
    const folderId = newId('f');
    const now = Date.now();
    this.folders = [{ id: folderId, name: 'Getting started', createdAt: nowIso() }];
    const samples: Array<{ template: TemplateId; input: NewMacroInput; stamp: number }> = [
      {
        template: 'autoclicker',
        input: {
          name: 'Auto Clicker',
          description: 'Clicks the left mouse button 10 times with a short randomised pause. Turn on "Move cursor first" in the Click step to aim it.',
          icon: 'mouse-click',
          iconColor: '#4f8cff',
          tags: ['combat', 'clicks'],
          folderId,
          favorite: true
        },
        stamp: now - 1000 * 60 * 60 * 3
      },
      {
        template: 'lootgrabber',
        input: {
          name: 'Loot & Branch Demo',
          description: 'Shows loops, If/Else branches and logging. Pixel coordinates are examples — use the screen picker in the inspector to aim them at your game.',
          icon: 'gem',
          iconColor: '#f2b34c',
          tags: ['farming', 'example'],
          folderId,
          favorite: false
        },
        stamp: now - 1000 * 60 * 60 * 2
      },
      {
        template: 'afk',
        input: {
          name: 'AFK Tapper',
          description: 'Loops forever, tapping Space every 2 seconds (±0.5 s). Press F8 or Stop to end the run.',
          icon: 'ghost',
          iconColor: '#c77dff',
          tags: ['afk', 'example'],
          folderId,
          favorite: false
        },
        stamp: now - 1000 * 60 * 60
      }
    ];
    for (const s of samples) {
      const created = createMacroFromTemplate(s.template, s.input);
      const iso = new Date(s.stamp).toISOString();
      const macro: Macro = { ...created, createdAt: iso, updatedAt: iso };
      this.writeMacro(macro);
    }
    this.saveFolders();
  }

  /* ------------------------------------------------------------------ */
  /* Macros                                                              */
  /* ------------------------------------------------------------------ */

  private macroFile(id: string): string {
    // Ids are generated by newId() but guard against path traversal anyway.
    return join(this.macrosDir, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  }

  private writeMacro(macro: Macro): void {
    atomicWrite(this.macroFile(macro.id), JSON.stringify(macro, null, 2));
    this.macros.set(macro.id, macro);
  }

  listMacros(): Macro[] {
    return [...this.macros.values()];
  }

  getMacro(id: string): Macro | null {
    return this.macros.get(id) ?? null;
  }

  saveMacro(macro: Macro): Macro {
    const next: Macro = { ...macro, updatedAt: nowIso() };
    this.writeMacro(next);
    return next;
  }

  createMacro(input: NewMacroInput): Macro {
    const template = input.template ?? 'empty';
    let macro: Macro;
    if (template === 'empty') {
      macro = createEmptyMacro({
        name: input.name?.trim() || 'Untitled macro',
        description: input.description ?? '',
        icon: input.icon,
        iconColor: input.iconColor,
        tags: (input.tags ?? []).map(normalizeTag).filter(Boolean),
        folderId: input.folderId && this.folders.some((f) => f.id === input.folderId) ? input.folderId : null,
        favorite: input.favorite ?? false
      });
    } else {
      macro = createMacroFromTemplate(template, {
        name: input.name?.trim() || 'Untitled macro',
        description: input.description ?? '',
        icon: input.icon,
        iconColor: input.iconColor,
        tags: (input.tags ?? []).map(normalizeTag).filter(Boolean),
        folderId: input.folderId && this.folders.some((f) => f.id === input.folderId) ? input.folderId : null,
        favorite: input.favorite ?? false
      });
    }
    this.writeMacro(macro);
    return macro;
  }

  deleteMacro(id: string): void {
    this.macros.delete(id);
    const file = this.macroFile(id);
    if (existsSync(file)) rmSync(file, { force: true });
    // Drop a recovery draft that belongs to the deleted macro.
    const rec = this.readRecoveryRaw();
    if (rec && rec.macroId === id) this.clearRecovery();
    if (this.settings.recentIds.includes(id)) {
      this.settings = { ...this.settings, recentIds: this.settings.recentIds.filter((x) => x !== id) };
      this.saveSettings();
    }
  }

  duplicateMacro(id: string): Macro | null {
    const src = this.macros.get(id);
    if (!src) return null;
    const copy: Macro = {
      ...structuredClone(src),
      id: newId('m'),
      name: `${src.name} copy`.slice(0, 120),
      favorite: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      stats: { runs: 0, lastRunAt: null, lastRunStatus: null }
    };
    this.writeMacro(copy);
    return copy;
  }

  recordRun(id: string, status: 'success' | 'error' | 'stopped'): Macro | null {
    const macro = this.macros.get(id);
    if (!macro) return null;
    const next: Macro = {
      ...macro,
      stats: { runs: (macro.stats?.runs ?? 0) + 1, lastRunAt: nowIso(), lastRunStatus: status }
    };
    // Stats updates must not reorder the library by "last modified".
    this.writeMacro(next);
    return next;
  }

  setFolder(id: string, folderId: string | null): void {
    const macro = this.macros.get(id);
    if (!macro) return;
    this.writeMacro({ ...macro, folderId, updatedAt: nowIso() });
  }

  /* ------------------------------------------------------------------ */
  /* Folders                                                             */
  /* ------------------------------------------------------------------ */

  private saveFolders(): void {
    atomicWrite(this.foldersFile, JSON.stringify(this.folders, null, 2));
  }

  listFolders(): Folder[] {
    return [...this.folders];
  }

  addFolder(name: string): Folder[] {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw new Error('Folder name cannot be empty.');
    if (this.folders.some((f) => f.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`A folder named "${clean}" already exists.`);
    }
    this.folders.push({ id: newId('f'), name: clean, createdAt: nowIso() });
    this.saveFolders();
    return this.listFolders();
  }

  renameFolder(id: string, name: string): Folder[] {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw new Error('Folder name cannot be empty.');
    const folder = this.folders.find((f) => f.id === id);
    if (!folder) throw new Error('That folder no longer exists.');
    if (this.folders.some((f) => f.id !== id && f.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`A folder named "${clean}" already exists.`);
    }
    folder.name = clean;
    this.saveFolders();
    return this.listFolders();
  }

  removeFolder(id: string): Folder[] {
    this.folders = this.folders.filter((f) => f.id !== id);
    this.saveFolders();
    // Macros in the removed folder become unfiled.
    for (const macro of [...this.macros.values()]) {
      if (macro.folderId === id) this.writeMacro({ ...macro, folderId: null });
    }
    return this.listFolders();
  }

  /* ------------------------------------------------------------------ */
  /* Settings                                                            */
  /* ------------------------------------------------------------------ */

  private saveSettings(): void {
    atomicWrite(this.settingsFile, JSON.stringify(this.settings, null, 2));
  }

  getSettings(): AppSettings {
    // Prune recent ids that no longer exist.
    const recentIds = this.settings.recentIds.filter((id) => this.macros.has(id));
    if (recentIds.length !== this.settings.recentIds.length) {
      this.settings = { ...this.settings, recentIds };
    }
    return { ...this.settings, recentIds: [...recentIds] };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.settings = this.sanitizeSettings({ ...this.settings, ...patch });
    this.saveSettings();
    return this.getSettings();
  }

  pushRecent(id: string): AppSettings {
    const recentIds = [id, ...this.settings.recentIds.filter((x) => x !== id)].slice(0, 12);
    return this.updateSettings({ recentIds });
  }

  /* ------------------------------------------------------------------ */
  /* Recovery / autosave draft                                           */
  /* ------------------------------------------------------------------ */

  private readRecoveryRaw(): { macroId: string; savedAt: string; draft: Macro } | null {
    if (!existsSync(this.recoveryFile)) return null;
    try {
      const raw = readJson(this.recoveryFile) as { macroId?: unknown; savedAt?: unknown; draft?: unknown };
      if (typeof raw.macroId !== 'string' || !raw.draft) return null;
      const { macro } = sanitizeMacro(raw.draft);
      return { macroId: raw.macroId, savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : nowIso(), draft: { ...macro, id: raw.macroId } };
    } catch {
      return null;
    }
  }

  writeRecovery(macro: Macro): void {
    atomicWrite(this.recoveryFile, JSON.stringify({ macroId: macro.id, savedAt: nowIso(), draft: macro }));
  }

  clearRecovery(): void {
    if (existsSync(this.recoveryFile)) rmSync(this.recoveryFile, { force: true });
  }

  /** Returns the unsaved draft when it differs from the stored macro. */
  getRecovery(): RecoveryInfo | null {
    const rec = this.readRecoveryRaw();
    if (!rec) return null;
    const saved = this.macros.get(rec.macroId) ?? null;
    if (!saved) {
      // The macro was deleted — the draft is meaningless.
      this.clearRecovery();
      return null;
    }
    if (sameContent(rec.draft, saved)) return null;
    return { macroId: rec.macroId, savedAt: rec.savedAt, draft: rec.draft, saved };
  }

  /* ------------------------------------------------------------------ */
  /* Import / export helpers                                             */
  /* ------------------------------------------------------------------ */

  /** Validates and stores imported file contents. Handles id collisions. */
  importFiles(files: Array<{ name: string; text: string }>): { macros: Macro[]; warnings: string[]; errors: string[] } {
    const macros: Macro[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    for (const file of files) {
      try {
        const parsed = parseMacroFile(file.text);
        let macro = parsed.macro;
        for (const w of parsed.warnings) warnings.push(`${file.name}: ${w}`);
        if (this.macros.has(macro.id)) {
          macro = { ...regenerateMacroId(macro), name: `${macro.name} (imported)`.slice(0, 120), favorite: false };
          warnings.push(`${file.name}: a macro with this id already exists — imported as "${macro.name}".`);
        }
        if (macro.folderId && !this.folders.some((f) => f.id === macro.folderId)) {
          macro = { ...macro, folderId: null };
        }
        const saved: Macro = { ...macro, createdAt: nowIso(), updatedAt: nowIso(), stats: { runs: 0, lastRunAt: null, lastRunStatus: null } };
        this.writeMacro(saved);
        macros.push(saved);
      } catch (err) {
        errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { macros, warnings, errors };
  }

  exportFileContent(macro: Macro): { fileName: string; content: string } {
    return { fileName: `${safeName(macro.name)}.mmacro`, content: serializeMacroFile(macro) };
  }
}

function safeName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  return cleaned || 'macro';
}
