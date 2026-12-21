import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Search, X } from 'lucide-react';
import { listActions, type ActionDefinition } from '@core/actions';
import { getDef, portLabel } from '@core/flow';
import { ENTRY_SLOT } from '@core/flow';
import { useEditorStore } from '../../stores/editorStore';
import { ActionGlyph, CATEGORY_ORDER, actionColor, categoryColor } from '../../utils/icons';
import { cx } from '../../utils/format';

function itemSummary(def: ActionDefinition): string {
  try {
    return def.summary(def.defaults());
  } catch {
    return def.description;
  }
}

export function Library() {
  const macro = useEditorStore((s) => s.macro);
  const addTarget = useEditorStore((s) => s.addTarget);
  const setAddTarget = useEditorStore((s) => s.setAddTarget);
  const addAction = useEditorStore((s) => s.addAction);

  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [draggingType, setDraggingType] = useState<string | null>(null);

  const actions = useMemo(() => listActions(), []);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, ActionDefinition[]>();
    for (const def of actions) {
      if (q && !`${def.title} ${def.category} ${def.description} ${def.type}`.toLowerCase().includes(q)) continue;
      const list = map.get(def.category) ?? [];
      list.push(def);
      map.set(def.category, list);
    }
    const cats = [...CATEGORY_ORDER.filter((c) => map.has(c)), ...[...map.keys()].filter((c) => !CATEGORY_ORDER.includes(c)).sort()];
    return cats.map((cat) => ({ category: cat, items: map.get(cat) ?? [] }));
  }, [actions, query]);

  const targetInfo = useMemo(() => {
    if (!macro) return { label: 'End of main timeline', nested: false };
    if (addTarget.parentId === null) return { label: 'End of main timeline', nested: false };
    const parent = macro.actions.find((a) => a.id === addTarget.parentId);
    if (!parent) return { label: 'End of main timeline', nested: false };
    const def = getDef(parent.type);
    return { label: `${parent.label?.trim() || def.title} › ${portLabel(def, addTarget.port)}`, nested: true };
  }, [macro, addTarget]);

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
                  {items.map((def) => (
                    <button
                      key={def.type}
                      type="button"
                      className={cx('lib-item', draggingType === def.type && 'dragging')}
                      title={`${def.title} — ${def.description}\n\nClick to add · or drag onto the timeline/canvas.`}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-monomacro-action', def.type);
                        e.dataTransfer.setData('text/plain', def.title);
                        e.dataTransfer.effectAllowed = 'copy';
                        setDraggingType(def.type);
                      }}
                      onDragEnd={() => setDraggingType(null)}
                      onClick={() => addAction(def.type)}
                    >
                      <span className="lib-item-icon" style={{ color: actionColor(def), background: `${actionColor(def)}14`, borderColor: `${actionColor(def)}33` }}>
                        <ActionGlyph icon={def.icon} size={14} />
                      </span>
                      <span className="lib-item-text">
                        <span className="lib-item-title">{def.title}</span>
                        <span className="lib-item-sub">{itemSummary(def)}</span>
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
          <button className="icon-btn icon-btn-xs" title="Add to end of main timeline instead" onClick={() => setAddTarget(ENTRY_SLOT)}>
            <X size={13} />
          </button>
        )}
      </div>
    </aside>
  );
}
