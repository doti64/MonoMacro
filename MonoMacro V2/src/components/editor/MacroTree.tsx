/** Macro hierarchy: main script, scripts, custom operations, assets and macro settings. */
import { Fragment, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Blocks, CornerDownRight, ChevronDown, ChevronRight, Copy, FileCode, FileText, Flag, Image, MoreHorizontal, Pencil, Plus, Settings2, Trash2 } from 'lucide-react';
import { ASSET_TYPES, callSpec, moveItem, moveOperation, operationsOf, ownerOf, type ScriptKind } from '@core/project';
import type { MacroScript, ScriptInfo } from '@core/types';
import { requestDeleteAsset, requestDeleteScript } from '../../stores/editorActions';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';
import { MenuButton, type MenuItem } from '../common/MenuButton';
import { importAssets, promptNewScript, promptRenameAsset, promptRenameScript } from './projectPrompts';

function Row({ icon, label, note, active, shown, nested, fold, menu, dragSpec, onClick, onRename }: {
  icon: ReactNode;
  label: string;
  note?: string;
  /** The script open in the editor. */
  active?: boolean;
  /** Shown in the inspector. */
  shown?: boolean;
  /** Belongs to the script above it. */
  nested?: boolean;
  /** Shows or hides what belongs to this row. */
  fold?: { open: boolean; toggle: () => void };
  menu?: MenuItem[];
  dragSpec?: string;
  onClick: () => void;
  onRename?: () => void;
}) {
  return (
    <div className={cx('tree-row', active && 'is-active', shown && 'is-shown', nested && 'is-nested')}>
      {fold && (
        <button type="button" className="tree-row-fold" aria-expanded={fold.open} aria-label={`Custom operations of ${label}`} title={fold.open ? 'Hide custom operations' : 'Show custom operations'} onClick={fold.toggle}>
          {fold.open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
      )}
      <button
        type="button"
        className="tree-row-main"
        title={label}
        aria-current={active || undefined}
        draggable={!!dragSpec}
        onDragStart={(e) => {
          if (!dragSpec) return;
          e.dataTransfer.setData('application/x-monomacro-action', dragSpec);
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onClick={onClick}
        onDoubleClick={onRename}
        onKeyDown={(e) => {
          if (e.key === 'F2') onRename?.();
        }}
      >
        {icon}
        <span className="tree-row-label">{label}</span>
        {note && <span className="tree-row-note">{note}</span>}
      </button>
      {menu && <MenuButton className="icon-btn icon-btn-xs tree-row-menu" title={`Actions for ${label}`} trigger={<MoreHorizontal size={13} />} menuWidth={190} items={menu} />}
    </div>
  );
}

function Section({ title, count, addLabel, onAdd, children }: { title: string; count: number; addLabel: string; onAdd: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="tree-section">
      <div className="tree-section-head">
        <button type="button" className="lib-category-head" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="lib-category-name">{title}</span>
          <span className="lib-category-count">{count}</span>
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-xs"
          title={addLabel}
          aria-label={addLabel}
          onClick={() => {
            setOpen(true);
            onAdd();
          }}
        >
          <Plus size={13} />
        </button>
      </div>
      {open && children}
    </section>
  );
}

export function MacroTree() {
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);
  const panel = useEditorStore((s) => s.panel);
  const openScript = useEditorStore((s) => s.openScript);
  const showPanel = useEditorStore((s) => s.showPanel);
  const mutateDoc = useEditorStore((s) => s.mutateDoc);
  const fileRef = useRef<HTMLInputElement>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  if (!doc) return null;

  const moves = (id: string, index: number, count: number): MenuItem[] => [
    { label: 'Move up', icon: <ArrowUp size={14} />, disabled: index === 0, separatorBefore: true, onClick: () => mutateDoc((m) => moveItem(m, id, -1)) },
    { label: 'Move down', icon: <ArrowDown size={14} />, disabled: index === count - 1, onClick: () => mutateDoc((m) => moveItem(m, id, 1)) }
  ];

  const setOpen = (id: string, open: boolean): void => {
    const next = new Set(folded);
    if (open) next.delete(id);
    else next.add(id);
    setFolded(next);
  };

  const createOperation = (owner: string): void => {
    setOpen(owner, true);
    promptNewScript('operation', owner);
  };

  /** A script with its custom operations. */
  const scriptRows = (kind: ScriptKind, info: ScriptInfo, index: number, count: number): ReactNode => {
    const operations = operationsOf(doc, info.id);
    return (
      <Fragment key={info.id}>
        {scriptRow(kind, info, index, count, operations.length)}
        {!folded.has(info.id) && operations.map((o, i) => scriptRow('operation', o, i, operations.length))}
      </Fragment>
    );
  };

  const scriptRow = (kind: ScriptKind, info: ScriptInfo, index: number, count: number, operations = 0): ReactNode => {
    const menu: MenuItem[] = [
      { label: 'Rename', icon: <Pencil size={14} />, onClick: () => promptRenameScript(info.id) },
      { label: 'Duplicate', icon: <Copy size={14} />, onClick: () => useEditorStore.getState().copyScript(info.id) }
    ];
    if (kind !== 'operation') menu.push({ label: 'New custom operation', icon: <Plus size={14} />, separatorBefore: true, onClick: () => createOperation(info.id) });
    if (kind === 'script') menu.push({ label: 'Set as entry point', icon: <Flag size={14} />, onClick: () => useEditorStore.getState().makeEntry(info.id) });
    if (kind === 'operation') {
      const home = ownerOf(doc, info as MacroScript).id;
      const others = [doc.entry, ...doc.scripts].filter((s) => s.id !== home);
      // More are in the settings of the operation.
      others.slice(0, 6).forEach((s, i) =>
        menu.push({ label: `Move to ${s.name}`, icon: <CornerDownRight size={14} />, separatorBefore: i === 0, onClick: () => mutateDoc((m) => moveOperation(m, info.id, s.id)) })
      );
    }
    if (kind !== 'entry') {
      menu.push(...moves(info.id, index, count), { label: 'Delete', icon: <Trash2 size={14} />, danger: true, separatorBefore: true, onClick: () => requestDeleteScript(info.id) });
    }
    return (
      <Row
        key={info.id}
        icon={kind === 'entry' ? <Flag size={13} /> : kind === 'operation' ? <Blocks size={13} /> : <FileCode size={13} />}
        label={info.name}
        note={kind === 'entry' ? 'entry' : undefined}
        active={info.id === scriptId}
        nested={kind === 'operation'}
        fold={operations > 0 ? { open: !folded.has(info.id), toggle: () => setOpen(info.id, folded.has(info.id)) } : undefined}
        dragSpec={kind === 'entry' ? undefined : callSpec(kind, info.id)}
        menu={menu}
        onClick={() => openScript(info.id)}
        onRename={() => promptRenameScript(info.id)}
      />
    );
  };

  return (
    <div className="macro-tree">
      <div className="panel-head">
        <span className="section-label">Macro</span>
      </div>
      <nav className="tree-body" aria-label="Macro contents">
        <Row icon={<Settings2 size={13} />} label="Macro settings" shown={panel === 'macro'} onClick={() => showPanel('macro')} />
        {scriptRows('entry', doc.entry, 0, 1)}
        <Section title="Scripts" count={doc.scripts.length} addLabel="New script" onAdd={() => promptNewScript('script')}>
          {doc.scripts.map((s, i) => scriptRows('script', s, i, doc.scripts.length))}
        </Section>
        <Section title="Assets" count={doc.assets.length} addLabel="Add asset" onAdd={() => fileRef.current?.click()}>
          {doc.assets.map((a, i) => (
            <Row
              key={a.id}
              icon={a.mime.startsWith('image/') ? <Image size={13} /> : <FileText size={13} />}
              label={a.name}
              shown={panel === `asset:${a.id}`}
              onClick={() => showPanel(`asset:${a.id}`)}
              onRename={() => promptRenameAsset(a.id)}
              menu={[
                { label: 'Rename', icon: <Pencil size={14} />, onClick: () => promptRenameAsset(a.id) },
                ...moves(a.id, i, doc.assets.length),
                { label: 'Delete', icon: <Trash2 size={14} />, danger: true, separatorBefore: true, onClick: () => requestDeleteAsset(a.id) }
              ]}
            />
          ))}
        </Section>
      </nav>
      <input
        ref={fileRef}
        type="file"
        hidden
        multiple
        accept={Object.keys(ASSET_TYPES).map((x) => `.${x}`).join(',')}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          void importAssets(files);
        }}
      />
    </div>
  );
}
