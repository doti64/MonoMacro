import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpDown,
  CircleHelp,
  CirclePlay,
  Copy,
  FileDown,
  FileUp,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  History,
  LayoutGrid,
  LibraryBig,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Star,
  Tag,
  Trash2,
  X
} from 'lucide-react';
import { countSteps } from '@core/project';
import type { Macro } from '@core/types';
import { normalizeTag } from '@core/util';
import { confirmAction, toast, useAppStore, type ConfirmRequest } from '../stores/appStore';
import { useEditorStore } from '../stores/editorStore';
import { useRunStore } from '../stores/runStore';
import { cx, fullDate, pluralize, relativeTime } from '../utils/format';
import { MacroCard } from '../components/home/MacroCard';
import { NewMacroDialog } from '../components/home/NewMacroDialog';
import { RunBanner } from '../components/home/RunBanner';

type Nav = { kind: 'all' } | { kind: 'favorites' } | { kind: 'recent' } | { kind: 'folder'; id: string } | { kind: 'tag'; id: string };
type SortKey = 'updated' | 'name' | 'created' | 'runs';

const SORT_LABELS: Record<SortKey, string> = {
  updated: 'Last modified',
  name: 'Name (A–Z)',
  created: 'Recently created',
  runs: 'Most run'
};

export function HomeScreen() {
  const macros = useAppStore((s) => s.macros);
  const folders = useAppStore((s) => s.folders);
  const settings = useAppStore((s) => s.settings);
  const recovery = useAppStore((s) => s.recovery);
  const backend = useAppStore((s) => s.backend);
  const backendLoading = useAppStore((s) => s.backendLoading);
  const openEditor = useAppStore((s) => s.openEditor);
  const openSettings = useAppStore((s) => s.openSettings);
  const openHelp = useAppStore((s) => s.openHelp);
  const toggleFavorite = useAppStore((s) => s.toggleFavorite);
  const duplicateMacro = useAppStore((s) => s.duplicateMacro);
  const deleteMacro = useAppStore((s) => s.deleteMacro);
  const exportMacros = useAppStore((s) => s.exportMacros);
  const importMacros = useAppStore((s) => s.importMacros);
  const refreshMacros = useAppStore((s) => s.refreshMacros);
  const refreshBackend = useAppStore((s) => s.refreshBackend);
  const addFolder = useAppStore((s) => s.addFolder);
  const renameFolder = useAppStore((s) => s.renameFolder);
  const removeFolder = useAppStore((s) => s.removeFolder);
  const restoreRecovery = useAppStore((s) => s.restoreRecovery);
  const discardRecovery = useAppStore((s) => s.discardRecovery);
  const setConfirm = useAppStore((s) => s.setConfirm);
  const runInfo = useRunStore((s) => s.info);
  const startRun = useRunStore((s) => s.startRun);

  const [nav, setNav] = useState<Nav>({ kind: 'all' });
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('updated');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [newOpen, setNewOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  // Keep the active filter valid when folders / tags / macros change.
  useEffect(() => {
    if (nav.kind === 'folder' && !folderById.has(nav.id)) setNav({ kind: 'all' });
    if (nav.kind === 'tag' && !macros.some((m) => m.tags.includes(nav.id))) setNav({ kind: 'all' });
  }, [nav, folderById, macros]);

  useEffect(() => {
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => macros.some((m) => m.id === id)));
      return next.size === prev.size ? prev : next;
    });
  }, [macros]);

  const tagCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of macros) for (const t of m.tags) map.set(t, (map.get(t) ?? 0) + 1);
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [macros]);

  const recentMacros = useMemo(
    () => settings.recentIds.map((id) => macros.find((m) => m.id === id)).filter((m): m is Macro => !!m),
    [settings.recentIds, macros]
  );

  const filtered = useMemo(() => {
    let list: Macro[];
    if (nav.kind === 'recent') list = recentMacros;
    else if (nav.kind === 'favorites') list = macros.filter((m) => m.favorite);
    else if (nav.kind === 'folder') list = macros.filter((m) => m.folderId === nav.id);
    else if (nav.kind === 'tag') list = macros.filter((m) => m.tags.includes(nav.id));
    else list = [...macros];

    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter((m) => {
        const haystack = `${m.name} ${m.description} ${m.tags.join(' ')} ${folderById.get(m.folderId ?? '')?.name ?? ''}`.toLowerCase();
        return haystack.includes(q);
      });
    }
    if (nav.kind !== 'recent') {
      list = [...list].sort((a, b) => {
        switch (sort) {
          case 'name':
            return a.name.localeCompare(b.name);
          case 'created':
            return Date.parse(b.createdAt) - Date.parse(a.createdAt);
          case 'runs':
            return b.stats.runs - a.stats.runs || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
          default:
            return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        }
      });
    }
    return list;
  }, [macros, nav, recentMacros, query, sort, folderById]);

  const counts = useMemo(
    () => ({
      all: macros.length,
      favorites: macros.filter((m) => m.favorite).length,
      recent: recentMacros.length,
      folders: new Map(folders.map((f) => [f.id, macros.filter((m) => m.folderId === f.id).length]))
    }),
    [macros, folders, recentMacros]
  );

  const heading = useMemo(() => {
    switch (nav.kind) {
      case 'favorites':
        return { title: 'Favorites', desc: 'Macros you pinned for quick access.' };
      case 'recent':
        return { title: 'Recent', desc: 'Macros you opened most recently.' };
      case 'folder':
        return { title: folderById.get(nav.id)?.name ?? 'Folder', desc: 'Macros stored in this folder.' };
      case 'tag':
        return { title: `#${nav.id}`, desc: 'Macros tagged with this label.' };
      default:
        return { title: 'All macros', desc: 'Every macro saved on this computer.' };
    }
  }, [nav, folderById]);

  const activeFilter = nav.kind !== 'all' || query.trim() !== '';
  const selectedMacros = useMemo(() => macros.filter((m) => selected.has(m.id)), [macros, selected]);

  const toggleBulk = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllVisible = (): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = filtered.length > 0 && filtered.every((m) => next.has(m.id));
      if (allSelected) for (const m of filtered) next.delete(m.id);
      else for (const m of filtered) next.add(m.id);
      return next;
    });
  };

  const clearFilters = (): void => {
    setNav({ kind: 'all' });
    setQuery('');
  };

  const handleImport = async (): Promise<void> => {
    setImporting(true);
    try {
      await importMacros();
    } finally {
      setImporting(false);
    }
  };

  const handleRefresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await refreshMacros();
      void refreshBackend(true);
    } finally {
      setRefreshing(false);
    }
  };

  const runDry = (macro: Macro): void => {
    void startRun({ macroId: macro.id, mode: 'dry', source: 'home' });
  };

  const askDelete = (macro: Macro): void => {
    const req: ConfirmRequest = {
      title: `Delete "${macro.name}"?`,
      message: 'This permanently removes the macro from your library, together with its run statistics.',
      detail: 'Exported .mmacro files are not affected. This cannot be undone.',
      confirmLabel: 'Delete macro',
      danger: true,
      onConfirm: async () => {
        const ok = await deleteMacro(macro.id);
        if (!ok) throw new Error('The macro could not be deleted.');
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(macro.id);
          return next;
        });
      }
    };
    confirmAction(req, true);
  };

  const askBulkDelete = (): void => {
    const list = selectedMacros;
    setConfirm({
      title: `Delete ${pluralize(list.length, 'selected macro')}?`,
      message: 'The selected macros and their run statistics will be permanently removed from your library.',
      detail: 'Exported .mmacro files are not affected. This cannot be undone.',
      confirmLabel: `Delete ${list.length} macro${list.length === 1 ? '' : 's'}`,
      danger: true,
      onConfirm: async () => {
        for (const m of list) {
          await window.monomacro.macros.remove(m.id);
        }
        setSelected(new Set());
        await refreshMacros();
        toast('info', `${list.length} macro${list.length === 1 ? '' : 's'} deleted`);
      }
    });
  };

  const navBtn = (active: boolean): string => cx('nav-item', active && 'active');

  return (
    <div className="home">
      <aside className="sidebar">
        <div className="sidebar-scroll">
          <div className="sidebar-section">
            <div className="section-label">Library</div>
            <button className={navBtn(nav.kind === 'all')} onClick={() => setNav({ kind: 'all' })}>
              <LibraryBig size={15} />
              <span className="nav-label">All macros</span>
              <span className="nav-count">{counts.all}</span>
            </button>
            <button className={navBtn(nav.kind === 'favorites')} onClick={() => setNav({ kind: 'favorites' })}>
              <Star size={15} />
              <span className="nav-label">Favorites</span>
              <span className="nav-count">{counts.favorites}</span>
            </button>
            <button className={navBtn(nav.kind === 'recent')} onClick={() => setNav({ kind: 'recent' })}>
              <History size={15} />
              <span className="nav-label">Recent</span>
              <span className="nav-count">{counts.recent}</span>
            </button>
          </div>

          <div className="sidebar-section">
            <div className="section-label section-label-row">
              <span>Folders</span>
              <button className="icon-btn icon-btn-xs" title="New folder" onClick={addFolder}>
                <FolderPlus size={14} />
              </button>
            </div>
            {folders.length === 0 && <div className="sidebar-empty">No folders yet. Create one to group macros.</div>}
            {folders.map((f) => (
              <div key={f.id} className={cx('nav-folder', nav.kind === 'folder' && nav.id === f.id && 'active')}>
                <button className="nav-item nav-folder-main" onClick={() => setNav({ kind: 'folder', id: f.id })} title={f.name}>
                  {nav.kind === 'folder' && nav.id === f.id ? <FolderOpen size={15} /> : <Folder size={15} />}
                  <span className="nav-label">{f.name}</span>
                  <span className="nav-count">{counts.folders.get(f.id) ?? 0}</span>
                </button>
                <span className="nav-folder-actions">
                  <button className="icon-btn icon-btn-xs" title="Rename folder" onClick={() => renameFolder(f)}>
                    <Pencil size={12} />
                  </button>
                  <button className="icon-btn icon-btn-xs" title="Remove folder" onClick={() => removeFolder(f)}>
                    <Trash2 size={12} />
                  </button>
                </span>
              </div>
            ))}
          </div>

          {tagCounts.length > 0 && (
            <div className="sidebar-section">
              <div className="section-label">Tags</div>
              <div className="tag-cloud">
                {tagCounts.map(([tag, count]) => (
                  <button
                    key={tag}
                    className={cx('tag-filter', nav.kind === 'tag' && nav.id === tag && 'active')}
                    onClick={() => setNav(nav.kind === 'tag' && nav.id === tag ? { kind: 'all' } : { kind: 'tag', id: tag })}
                    title={`${count} macro${count === 1 ? '' : 's'} tagged #${tag}`}
                  >
                    <Tag size={11} />
                    {tag}
                    <span className="tag-filter-count">{count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="sidebar-foot">
          <div className="sidebar-backend">
            <div className="sidebar-backend-head">
              <span className="section-label" style={{ margin: 0 }}>
                Windows backend
              </span>
              <button className="icon-btn icon-btn-xs" title="Re-check helpers" onClick={() => void refreshBackend(true)} disabled={backendLoading}>
                <RefreshCw size={12} className={backendLoading ? 'spin' : undefined} />
              </button>
            </div>
            {(['input', 'screen', 'recorder'] as const).map((key) => (
              <div key={key} className="backend-row" title={backend ? backend[key].detail : 'Checking…'}>
                <span className={cx('dot', !backend ? 'dot-warn' : backend[key].ok ? 'dot-ok' : 'dot-err')} />
                <span className="backend-row-label">{key === 'input' ? 'Mouse & keyboard' : key === 'screen' ? 'Pixel reader' : 'Input recorder'}</span>
                <span className="backend-row-state">{!backend ? '…' : backend[key].ok ? 'ready' : 'unavailable'}</span>
              </div>
            ))}
          </div>
          <div className="sidebar-foot-buttons">
            <button className="btn btn-ghost btn-sm" onClick={() => openSettings(true)}>
              <Settings size={13} />
              Settings
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => openHelp(true)}>
              <CircleHelp size={13} />
              Help
            </button>
          </div>
        </div>
      </aside>

      <main className="home-main">
        {recovery && recovery.saved && (
          <div className="recovery-banner">
            <Sparkles size={15} className="recovery-icon" />
            <div className="recovery-text">
              <strong>Unsaved draft recovered</strong>
              <span>
                “{recovery.saved.name}” has edits from {relativeTime(recovery.savedAt)} that were not saved before the app closed.
              </span>
            </div>
            <button className="btn btn-sm btn-primary" onClick={restoreRecovery}>
              Restore draft
            </button>
            <button className="btn btn-sm btn-ghost" onClick={() => void discardRecovery()}>
              Discard
            </button>
          </div>
        )}

        <header className="home-header">
          <div className="home-heading">
            <h1>{heading.title}</h1>
            <p>
              {heading.desc} {filtered.length > 0 && <span className="home-heading-count">Showing {filtered.length} of {macros.length}.</span>}
            </p>
          </div>
          <div className="home-header-actions">
            <button className="btn" onClick={() => void handleImport()} disabled={importing} title="Import .mmacro files">
              <FileDown size={14} className={importing ? 'spin' : undefined} />
              {importing ? 'Importing…' : 'Import'}
            </button>
            <button className="btn btn-primary" onClick={() => setNewOpen(true)} title="Create a new macro">
              <Plus size={15} />
              New macro
            </button>
          </div>
        </header>

        <div className="home-toolbar">
          <div className="search-box">
            <Search size={14} />
            <input type="text" value={query} placeholder="Search by name, description, tag or folder…" onChange={(e) => setQuery(e.target.value)} aria-label="Search macros" />
            {query && (
              <button className="icon-btn icon-btn-xs" title="Clear search" onClick={() => setQuery('')}>
                <X size={13} />
              </button>
            )}
          </div>
          <div className="toolbar-group">
            <button className={cx('btn btn-sm', filterActive(nav) && 'btn-active')} onClick={selectAllVisible} disabled={filtered.length === 0} title="Select or deselect all visible macros">
              {filtered.length > 0 && filtered.every((m) => selected.has(m.id)) ? 'Deselect all' : 'Select all'}
            </button>
            <div className="select-wrap" title="Sort macros">
              <ArrowUpDown size={13} />
              <select className="select select-sm" value={sort} onChange={(e) => setSort(e.target.value as SortKey)} disabled={nav.kind === 'recent'} aria-label="Sort macros">
                {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                  <option key={k} value={k}>
                    {SORT_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            <div className="segmented segmented-icons">
              <button className={cx(view === 'grid' && 'active')} onClick={() => setView('grid')} title="Grid view">
                <LayoutGrid size={14} />
              </button>
              <button className={cx(view === 'list' && 'active')} onClick={() => setView('list')} title="List view">
                <List size={14} />
              </button>
            </div>
            <button className="icon-btn" onClick={() => void handleRefresh()} disabled={refreshing} title="Reload the library from disk">
              <RefreshCw size={14} className={refreshing ? 'spin' : undefined} />
            </button>
          </div>
        </div>

        {selected.size > 0 && (
          <div className="bulk-bar">
            <span className="bulk-count">{selected.size} selected</span>
            <button className="btn btn-sm" onClick={() => void exportMacros(selectedMacros)}>
              <FileUp size={13} />
              Export selected
            </button>
            <button className="btn btn-sm btn-danger-ghost" onClick={askBulkDelete}>
              <Trash2 size={13} />
              Delete selected
            </button>
            <button className="btn btn-sm btn-ghost" onClick={() => setSelected(new Set())}>
              Clear selection
            </button>
          </div>
        )}

        <div className={cx('home-scroll', view === 'list' && 'as-list')}>
          {filtered.length === 0 ? (
            <div className="empty-state">
              {macros.length === 0 ? (
                <>
                  <span className="empty-icon">
                    <LibraryBig size={28} />
                  </span>
                  <h2>Your macro library is empty</h2>
                  <p>Create your first macro from a template, or import a .mmacro file someone shared with you.</p>
                  <div className="empty-actions">
                    <button className="btn btn-primary" onClick={() => setNewOpen(true)}>
                      <Plus size={15} />
                      New macro
                    </button>
                    <button className="btn" onClick={() => void handleImport()}>
                      <FolderInput size={14} />
                      Import file
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span className="empty-icon">
                    <Search size={26} />
                  </span>
                  <h2>No macros match this view</h2>
                  <p>{query.trim() ? `Nothing matches “${query.trim()}” with the current filter.` : 'This view has no macros yet.'}</p>
                  {activeFilter && (
                    <div className="empty-actions">
                      <button className="btn" onClick={clearFilters}>
                        <X size={14} />
                        Clear filters
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className={cx('macro-grid', view === 'list' && 'macro-list')}>
              {filtered.map((macro) => (
                <MacroCard
                  key={macro.id}
                  macro={macro}
                  folderName={macro.folderId ? (folderById.get(macro.folderId)?.name ?? null) : null}
                  listView={view === 'list'}
                  bulkSelected={selected.has(macro.id)}
                  running={runInfo?.macroId === macro.id}
                  onOpen={() => openEditor(macro.id)}
                  onToggleSelect={() => toggleBulk(macro.id)}
                  onToggleFavorite={() => void toggleFavorite(macro.id)}
                  onRunDry={() => runDry(macro)}
                  menuItems={[
                    { label: 'Edit macro', icon: <Pencil size={14} />, onClick: () => openEditor(macro.id) },
                    { label: 'Dry run', icon: <CirclePlay size={14} />, onClick: () => runDry(macro), disabled: !!runInfo },
                    { label: 'Duplicate', icon: <Copy size={14} />, onClick: () => void duplicateMacro(macro.id) },
                    { label: 'Export .mmacro', icon: <FileUp size={14} />, onClick: () => void exportMacros([macro]) },
                    { label: 'Delete', icon: <Trash2 size={14} />, danger: true, separatorBefore: true, onClick: () => askDelete(macro) }
                  ]}
                />
              ))}
            </div>
          )}
          {filtered.length > 0 && (
            <div className="home-footnote">
              {pluralize(filtered.length, 'macro')} · {pluralize(filtered.reduce((n, m) => n + countSteps(m), 0), 'step')} · updated {relativeTime(macros.reduce<string | null>((latest, m) => (!latest || Date.parse(m.updatedAt) > Date.parse(latest) ? m.updatedAt : latest), null))}
              {macros.length > 0 && (
                <span title={fullDate(macros.reduce<string | null>((latest, m) => (!latest || Date.parse(m.updatedAt) > Date.parse(latest) ? m.updatedAt : latest), null))} />
              )}
            </div>
          )}
        </div>
      </main>

      <RunBanner />
      {newOpen && <NewMacroDialog onClose={() => setNewOpen(false)} onCreated={(macro) => openEditor(macro.id)} />}
    </div>
  );
}

function filterActive(nav: Nav): boolean {
  return nav.kind !== 'all';
}
