import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import { listActions, type ActionDefinition } from '@core/actions';
import { CALL_OPERATION, CALL_SCRIPT } from '@core/actions/script';
import { getDef, portLabel } from '@core/flow';
import { callSpec, getScript, recursionPath, stepTitle } from '@core/project';
import type { Macro } from '@core/types';
import { ENTRY_SLOT } from '@core/flow';
import { useEditorStore } from '../../stores/editorStore';
import { ActionGlyph, CATEGORY_ORDER, actionColor, categoryColor } from '../../utils/icons';
import { cx } from '../../utils/format';
import { MacroTree } from './MacroTree';

interface LibraryItem {
  /** What is added: an action type, or a call with its target. */
  spec: string;
  def: ActionDefinition;
  sub: string;
  /** Why it cannot be added to the active script. */
  blocked?: string;
}

/** Built-in actions plus the scripts and custom operations of the macro. */
function libraryItems(doc: Macro | null, scriptId: string): LibraryItem[] {
  const items = listActions()
    .filter((def) => !def.hidden)
    .map((def): LibraryItem => ({ spec: def.type, def, sub: itemSummary(def) }));
  if (!doc) return items;
  const calls = (kind: 'script' | 'operation'): LibraryItem[] =>
    (kind === 'script' ? doc.scripts : doc.operations).map((s) => {
      const path = recursionPath(doc, scriptId, s.id);
      const base = getDef(kind === 'script' ? CALL_SCRIPT : CALL_OPERATION);
      return {
        spec: callSpec(kind, s.id),
        def: { ...base, title: s.name, description: s.description || base.description },
        sub: s.inputs.length > 0 ? s.inputs.map((i) => i.name).join(', ') : s.description || base.title,
        blocked: path ? `Cannot be used here, it would call itself: ${path.join(' → ')}` : undefined
      };
    });
  return [...items, ...calls('script'), ...calls('operation')];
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

  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [draggingType, setDraggingType] = useState<string | null>(null);

  const actions = useMemo(() => libraryItems(doc, scriptId), [doc, scriptId]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, LibraryItem[]>();
    for (const item of actions) {
      const { def } = item;
      if (q && !`${def.title} ${def.category} ${def.description} ${def.type}`.toLowerCase().includes(q)) continue;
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
                  {items.map(({ spec, def, sub, blocked }) => (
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
                  ))}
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
