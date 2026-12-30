import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import { MEMORY, listActions, type ActionDefinition } from '@core/actions';
import { CALL_OPERATION, CALL_SCRIPT } from '@core/actions/script';
import { getDef, portLabel } from '@core/flow';
import { callSpec, getScript, operationsOf, recursionPath, stepTitle } from '@core/project';
import type { Macro, MacroScript } from '@core/types';
import { ENTRY_SLOT } from '@core/flow';
import { useAppStore } from '../../stores/appStore';
import { useEditorStore } from '../../stores/editorStore';
import { ActionGlyph, CATEGORY_ORDER, actionColor, categoryColor } from '../../utils/icons';
import { cx } from '../../utils/format';
import { MacroTree } from './MacroTree';

interface LibraryItem {
  /** What is added: an action type, or a call with its target. */
  spec: string;
  def: ActionDefinition;
  sub: string;
  /** For custom operations: the script that defines them. */
  owner?: string;
  /** Why it cannot be added to the active script. */
  blocked?: string;
}

/** Built-in actions plus the scripts and custom operations of the macro. */
function libraryItems(doc: Macro | null, scriptId: string, memory: boolean): LibraryItem[] {
  const items = listActions()
    .filter((def) => !def.hidden && (memory || def.category !== MEMORY))
    .map((def): LibraryItem => ({ spec: def.type, def, sub: itemSummary(def) }));
  if (!doc) return items;
  const calls = (kind: 'script' | 'operation', list: MacroScript[]): LibraryItem[] =>
    list.map((s) => {
      const path = recursionPath(doc, scriptId, s.id);
      const base = getDef(kind === 'script' ? CALL_SCRIPT : CALL_OPERATION);
      return {
        spec: callSpec(kind, s.id),
        def: { ...base, title: s.name, description: s.description || base.description },
        sub: s.inputs.length > 0 ? s.inputs.map((i) => i.name).join(', ') : s.description || base.title,
        blocked: path ? `Cannot be used here, it would call itself: ${path.join(' → ')}` : undefined
      };
    });
  // In the order of the scripts, so that those of one script are together.
  const operations = [doc.entry, ...doc.scripts].flatMap((s) => calls('operation', operationsOf(doc, s.id)).map((item) => ({ ...item, owner: s.name })));
  return [...items, ...calls('script', doc.scripts), ...operations];
}

const CUSTOM = 'Custom';

/** Custom operations by the script that defines them, in order. Names of scripts are unique. */
function byOwner(items: LibraryItem[]): Array<[string, LibraryItem[]]> {
  const map = new Map<string, LibraryItem[]>();
  for (const item of items) map.set(item.owner ?? '', [...(map.get(item.owner ?? '') ?? []), item]);
  return [...map];
}

function itemSummary(def: ActionDefinition): string {
  try {
    return def.summary(def.defaults());
  } catch {
    return def.description;
  }
}

export function Library() {
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);
  const macro = useEditorStore((s) => s.macro);
  const addTarget = useEditorStore((s) => s.addTarget);
  const setAddTarget = useEditorStore((s) => s.setAddTarget);
  const addAction = useEditorStore((s) => s.addAction);
  // Optional steps, see Settings > Memory access.
  const memory = useAppStore((s) => s.settings.allowMemory);

  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [draggingType, setDraggingType] = useState<string | null>(null);

  const actions = useMemo(() => libraryItems(doc, scriptId, memory), [doc, scriptId, memory]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, LibraryItem[]>();
    for (const item of actions) {
      const { def } = item;
      if (q && !`${def.title} ${def.category} ${def.description} ${def.type} ${item.owner ?? ''}`.toLowerCase().includes(q)) continue;
      const list = map.get(def.category) ?? [];
      list.push(item);
      map.set(def.category, list);
    }
    const cats = [...CATEGORY_ORDER.filter((c) => map.has(c)), ...[...map.keys()].filter((c) => !CATEGORY_ORDER.includes(c)).sort()];
    return cats.map((cat) => ({ category: cat, items: map.get(cat) ?? [] }));
  }, [actions, query]);

  const targetInfo = useMemo(() => {
    const script = doc && getScript(doc, scriptId);
    const endLabel = script && script.kind !== 'entry' ? `End of ${script.info.name}` : 'End of main timeline';
    if (!macro) return { label: endLabel, nested: false };
    if (addTarget.parentId === null) return { label: endLabel, nested: false };
    const parent = macro.actions.find((a) => a.id === addTarget.parentId);
    if (!parent) return { label: endLabel, nested: false };
    const def = getDef(parent.type);
    return { label: `${stepTitle(macro, parent)} › ${portLabel(def, addTarget.port)}`, nested: true };
  }, [doc, scriptId, macro, addTarget]);

  const toggleCategory = (cat: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  const renderItem = ({ spec, def, sub, blocked }: LibraryItem) => (
    <button
      key={spec}
      type="button"
      className={cx('lib-item', draggingType === spec && 'dragging')}
      title={blocked ?? `${def.title} — ${def.description}\n\nClick to add · or drag onto the timeline/canvas.`}
      disabled={!!blocked}
      draggable={!blocked}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-monomacro-action', spec);
        e.dataTransfer.setData('text/plain', def.title);
        e.dataTransfer.effectAllowed = 'copy';
        setDraggingType(spec);
      }}
      onDragEnd={() => setDraggingType(null)}
      onClick={() => addAction(spec)}
    >
      <span className="lib-item-icon" style={{ color: actionColor(def), background: `${actionColor(def)}14`, borderColor: `${actionColor(def)}33` }}>
        <ActionGlyph icon={def.icon} size={14} />
      </span>
      <span className="lib-item-text">
        <span className="lib-item-title">{def.title}</span>
        <span className="lib-item-sub">{sub}</span>
      </span>
      <Plus size={13} className="lib-item-plus" />
    </button>
  );

  const total = actions.length;
  const matched = groups.reduce((n, g) => n + g.items.length, 0);

  return (
    <aside className="library">
      <MacroTree />
      <div className="panel-head">
        <span className="section-label">Action library</span>
        <span className="panel-head-meta">{query.trim() ? `${matched} of ${total}` : `${total} actions`}</span>
      </div>
      <div className="library-search">
        <Search size={13} />
        <input
          type="text"
          value={query}
          placeholder="Search actions…"
          aria-label="Search actions"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setQuery('');
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        {query && (
          <button className="icon-btn icon-btn-xs" onClick={() => setQuery('')} title="Clear search">
            <X size={12} />
          </button>
        )}
      </div>

      <div className="library-list">
        {groups.length === 0 && (
          <div className="library-empty">
            <Search size={20} />
            <div>No actions match “{query.trim()}”.</div>
            <button className="btn btn-sm btn-ghost" onClick={() => setQuery('')}>
              Clear search
            </button>
          </div>
        )}
        {groups.map(({ category, items }) => {
          const isCollapsed = collapsed.has(category) && !query.trim();
          const catColor = categoryColor(category);
          return (
            <section key={category} className="lib-category">
              <button className="lib-category-head" onClick={() => toggleCategory(category)} aria-expanded={!isCollapsed}>
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span className="lib-category-dot" style={{ background: catColor }} />
                <span className="lib-category-name">{category}</span>
                <span className="lib-category-count">{items.length}</span>
              </button>
              {!isCollapsed && (
                <div className="lib-items">
                  {category === CUSTOM
                    ? byOwner(items).map(([owner, own]) => {
                        const key = `${CUSTOM}/${owner}`;
                        const hidden = collapsed.has(key) && !query.trim();
                        return (
                          <section key={owner} className="lib-subcategory">
                            <button className="lib-category-head" onClick={() => toggleCategory(key)} aria-expanded={!hidden} title={`Custom operations in ${owner}`}>
                              {hidden ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                              <span className="lib-category-name">{owner}</span>
                              <span className="lib-category-count">{own.length}</span>
                            </button>
                            {!hidden && own.map(renderItem)}
                          </section>
                        );
                      })
                    : items.map(renderItem)}
                </div>
              )}
            </section>
          );
        })}
      </div>

      <div className={cx('library-target', targetInfo.nested && 'nested')}>
        <div className="library-target-text">
          <span className="library-target-label">Click adds to</span>
          <span className="library-target-value" title={targetInfo.label}>
            {targetInfo.label}
          </span>
        </div>
        {targetInfo.nested && (
          <button className="icon-btn icon-btn-xs" title="Add to the end of the timeline instead" onClick={() => setAddTarget(ENTRY_SLOT)}>
            <X size={13} />
          </button>
        )}
      </div>
    </aside>
  );
}
