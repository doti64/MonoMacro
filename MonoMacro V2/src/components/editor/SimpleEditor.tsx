/**
 * Simple mode: a vertical, nested timeline of step cards.
 *
 * It renders the structured forest from `parseFlow` — the exact same data the
 * Advanced canvas edits as nodes and edges. Cards can be reordered by dragging,
 * grouped, collapsed and edited; branch slots (Then / Else / Body) are rendered
 * inside their parent card.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GripVertical,
  ListTree,
  Plus,
  Power,
  Trash2,
  Ungroup,
  SquareArrowOutUpRight,
  Unlink
} from 'lucide-react';
import { ENTRY_SLOT, collectSubtreeIds, flatOrder, getDef, nestedPorts, parseFlow, slotKey, type FlowNode, type SlotRef } from '@core/flow';
import { moveNode, ungroup, updateGroup, type InsertTarget } from '@core/ops';
import { callTarget, getScript, isCall, stepDef } from '@core/project';
import { formatMs } from '@core/util';
import { estimateLabel, estimateScriptMs, validateActionInstance, validateScript, type MacroIssue } from '@core/validate';
import type { ActionDefinition, ActionInstance, MacroGroup, Params } from '@core/types';
import { toast } from '../../stores/appStore';
import { useBreakpoints } from '../../stores/debugStore';
import { useEditorStore } from '../../stores/editorStore';
import { useRecordStore } from '../../stores/recordStore';
import { useRunStore } from '../../stores/runStore';
import { requestDeleteNodes, toggleActionEnabled } from '../../stores/editorActions';
import { cx, pluralize } from '../../utils/format';
import { ActionGlyph, actionColor, portColor } from '../../utils/icons';
import { BreakpointButton } from './BreakpointButton';
import { RecordBar } from './EditorHeader';

function safeSummary(def: ActionDefinition, params: Params): string {
  try {
    return def.summary(params);
  } catch {
    return def.description;
  }
}

const QUICK_START: Array<{ type: string; desc: string }> = [
  { type: 'mouse.click', desc: 'Click at a screen position' },
  { type: 'flow.wait', desc: 'Pause for a moment' },
  { type: 'mouse.move', desc: 'Move the cursor smoothly' },
  { type: 'key.press', desc: 'Press a key or shortcut' },
  { type: 'flow.loop', desc: 'Repeat a block of steps' },
  { type: 'flow.if', desc: 'Branch on a pixel colour' }
];

interface DropIndicator {
  id: string;
  where: 'before' | 'after';
}

function hasType(e: DragEvent, type: string): boolean {
  return Array.from(e.dataTransfer.types).includes(type);
}

function isInternalDrag(e: DragEvent): boolean {
  return hasType(e, 'application/x-monomacro-action') || hasType(e, 'application/x-monomacro-move');
}

export function SimpleEditor() {
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);
  const macro = useEditorStore((s) => s.macro);
  const selectedIds = useEditorStore((s) => s.selectedIds);
  const selectedGroupId = useEditorStore((s) => s.selectedGroupId);
  const addTarget = useEditorStore((s) => s.addTarget);
  const flash = useEditorStore((s) => s.flash);
  const setSelection = useEditorStore((s) => s.setSelection);
  const toggleSelect = useEditorStore((s) => s.toggleSelect);
  const clearSelection = useEditorStore((s) => s.clearSelection);
  const selectGroup = useEditorStore((s) => s.selectGroup);
  const setAddTarget = useEditorStore((s) => s.setAddTarget);
  const duplicateSelection = useEditorStore((s) => s.duplicateSelection);

  const runInfo = useRunStore((s) => s.info);
  const activeNodes = useRunStore((s) => s.activeNodes);
  const pausedNodeId = useRunStore((s) => s.paused?.nodeId ?? null);
  const breakpoints = useBreakpoints(macro?.id);
  const finishedRun = useRunStore((s) => s.finished);
  const recordActive = useRecordStore((s) => s.state.active);
  const batchSeq = useRecordStore((s) => s.batchSeq);

  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  const [slotOver, setSlotOver] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const lastBatchSeq = useRef(batchSeq);

  const forest = useMemo(() => (macro ? parseFlow(macro) : { entry: [], unlinked: [] }), [macro]);
  const byId = useMemo(() => new Map((macro?.actions ?? []).map((a) => [a.id, a])), [macro]);
  const groupById = useMemo(() => new Map((macro?.groups ?? []).map((g) => [g.id, g])), [macro]);
  const orderMap = useMemo(() => {
    const map = new Map<string, number>();
    flatOrder(forest).forEach((id, i) => map.set(id, i + 1));
    return map;
  }, [forest]);
  const issueByNode = useMemo(() => {
    const map = new Map<string, MacroIssue[]>();
    const ref = doc && getScript(doc, scriptId);
    if (!doc || !ref) return map;
    for (const issue of validateScript(doc, ref)) {
      if (!issue.nodeId) continue;
      const list = map.get(issue.nodeId) ?? [];
      list.push(issue);
      map.set(issue.nodeId, list);
    }
    return map;
  }, [doc, scriptId]);

  /* ---- Recorded steps stream into the end of the timeline ---- */
  useEffect(() => {
    if (batchSeq === lastBatchSeq.current) return;
    lastBatchSeq.current = batchSeq;
    const { batch } = useRecordStore.getState();
    if (batch.length === 0) return;
    useEditorStore.getState().addRecordedSteps(batch);
    window.setTimeout(() => {
      const el = scrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }, 60);
  }, [batchSeq]);

  /* ---- "Reveal step" requests from the inspector / issues list ---- */
  useEffect(() => {
    const onReveal = (ev: Event): void => {
      const id = (ev as CustomEvent<string>).detail;
      const st = useEditorStore.getState();
      const m = st.macro;
      const action = m?.actions.find((a) => a.id === id);
      if (!m || !action) return;
      if (action.groupId) {
        const g = m.groups.find((x) => x.id === action.groupId);
        if (g?.collapsedSimple) st.mutate((mm) => updateGroup(mm, g.id, { collapsedSimple: false }));
      }
      window.setTimeout(() => {
        const el = document.querySelector(`[data-step-id="${CSS.escape(id)}"]`);
        el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 50);
    };
    window.addEventListener('mm:reveal-node', onReveal);
    return () => window.removeEventListener('mm:reveal-node', onReveal);
  }, []);

  /* ---- Keep the step the debugger is paused at in view ---- */
  useEffect(() => {
    const focus = (id: string): void => {
      window.setTimeout(() => {
        document.querySelector(`[data-step-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
      }, 30);
    };
    const onFocus = (ev: Event): void => focus((ev as CustomEvent<string>).detail);
    // Also when this editor is opened while a run is already paused.
    const current = useRunStore.getState().paused;
    if (current) focus(current.nodeId);
    window.addEventListener('mm:debug-focus', onFocus);
    return () => window.removeEventListener('mm:debug-focus', onFocus);
  }, []);

  /* ---- Clear drag indicators whenever a drag ends anywhere ---- */
  useEffect(() => {
    const clear = (): void => {
      setDropIndicator(null);
      setSlotOver(null);
      setDraggingId(null);
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('drop', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('drop', clear);
    };
  }, []);

  const script = doc && getScript(doc, scriptId);
  if (!macro || !doc || !script) return null;
  const isEntry = script.kind === 'entry';

  const runningHere = runInfo?.macroId === macro.id;
  const pausedId = runningHere ? pausedNodeId : null;
  const runningIds = runningHere && !pausedId ? activeNodes : null;
  const failedNodeId =
    finishedRun && finishedRun.macroId === macro.id && finishedRun.result.status === 'error' ? (finishedRun.result.failedNodeId ?? null) : null;

  /* ------------------------------------------------------------------ */
  /* Drag & drop                                                         */
  /* ------------------------------------------------------------------ */

  const performDrop = (e: DragEvent, target: InsertTarget): void => {
    const dt = e.dataTransfer;
    const moveId = dt.getData('application/x-monomacro-move');
    const addType = dt.getData('application/x-monomacro-action');
    setDropIndicator(null);
    setSlotOver(null);
    setDraggingId(null);
    if (moveId) {
      const st = useEditorStore.getState();
      const cur = st.macro;
      if (!cur) return;
      const next = moveNode(cur, moveId, target);
      if (next === cur) {
        toast('warn', 'Cannot move the step there', 'A step cannot be dropped inside its own branch.');
        return;
      }
      st.mutate(() => next);
      st.setSelection([moveId]);
      return;
    }
    if (addType) {
      useEditorStore.getState().addAction(addType, target);
    }
  };

  const onCardDragOver = (e: DragEvent<HTMLDivElement>, nodeId: string): void => {
    if (!isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = hasType(e, 'application/x-monomacro-move') ? 'move' : 'copy';
    const rect = e.currentTarget.getBoundingClientRect();
    const where: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    if (!dropIndicator || dropIndicator.id !== nodeId || dropIndicator.where !== where) {
      setDropIndicator({ id: nodeId, where });
    }
    if (slotOver) setSlotOver(null);
  };

  const onCardDrop = (e: DragEvent<HTMLDivElement>, nodeId: string): void => {
    if (!isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const where: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    performDrop(e, where === 'before' ? { kind: 'before', nodeId } : { kind: 'after', nodeId });
  };

  const onSlotDragOver = (e: DragEvent<HTMLDivElement>, key: string): void => {
    if (!isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = hasType(e, 'application/x-monomacro-move') ? 'move' : 'copy';
    if (slotOver !== key) setSlotOver(key);
    if (dropIndicator) setDropIndicator(null);
  };

  const onSlotDrop = (e: DragEvent<HTMLDivElement>, target: InsertTarget): void => {
    if (!isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    performDrop(e, target);
  };

  /* ------------------------------------------------------------------ */
  /* Group helpers                                                       */
  /* ------------------------------------------------------------------ */

  const toggleGroupCollapsed = (groupId: string, collapsed: boolean): void => {
    useEditorStore.getState().mutate((m) => updateGroup(m, groupId, { collapsedSimple: collapsed }));
  };

  const ungroupGroup = (groupId: string): void => {
    const st = useEditorStore.getState();
    st.mutate((m) => ungroup(m, groupId));
    if (st.selectedGroupId === groupId) st.selectGroup(null);
  };

  const attachUnlinked = (firstId: string): void => {
    const st = useEditorStore.getState();
    st.mutate((m) => moveNode(m, firstId, { kind: 'slot', slot: ENTRY_SLOT, index: parseFlow(m).entry.length }));
    st.setSelection([firstId]);
  };

  /* ------------------------------------------------------------------ */
  /* Renderers                                                           */
  /* ------------------------------------------------------------------ */

  const renderSlotEnd = (slot: SlotRef, index: number, label: string): ReactNode => {
    const key = slotKey(slot);
    const isTarget = addTarget.parentId === slot.parentId && addTarget.port === slot.port;
    const over = slotOver === key;
    const nested = slot.parentId !== null;
    return (
      <div
        key={`slot:${key}`}
        className={cx('slot-end', nested ? 'slot-end-nested' : 'slot-end-main', isTarget && 'is-target', over && 'is-over')}
        title={
          nested
            ? 'Click to send new library actions into this branch. Drop library actions or dragged steps here.'
            : 'Click to send new library actions to the end of the timeline. Drop library actions or dragged steps here.'
        }
        onClick={(e) => {
          e.stopPropagation();
          setAddTarget(slot);
        }}
        onDragOver={(e) => onSlotDragOver(e, key)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && slotOver === key) setSlotOver(null);
        }}
        onDrop={(e) => onSlotDrop(e, { kind: 'slot', slot, index })}
      >
        <span className="slot-end-plus">
          <Plus size={nested ? 12 : 14} />
        </span>
        <span className="slot-end-label">{label}</span>
        {isTarget && <span className="slot-end-flag">Library target</span>}
        {over && <span className="slot-end-flag slot-end-flag-drop">Drop to add</span>}
      </div>
    );
  };

  const renderUnlinkedEnd = (lastId: string): ReactNode => {
    const key = `unlinked:${lastId}`;
    const over = slotOver === key;
    return (
      <div
        key={key}
        className={cx('slot-end', 'slot-end-nested', 'slot-end-unlinked', over && 'is-over')}
        title="Drop an action or dragged step here to append it to this unlinked chain."
        onDragOver={(e) => onSlotDragOver(e, key)}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && slotOver === key) setSlotOver(null);
        }}
        onDrop={(e) => onSlotDrop(e, { kind: 'after', nodeId: lastId })}
      >
        <span className="slot-end-plus">
          <Plus size={12} />
        </span>
        <span className="slot-end-label">Drop here to extend this chain</span>
        {over && <span className="slot-end-flag slot-end-flag-drop">Drop to add</span>}
      </div>
    );
  };

  const renderBlock = (node: FlowNode, opts: { unlinked?: boolean } = {}): ReactNode => {
    const action = byId.get(node.id);
    if (!action) return null;
    const def = stepDef(doc, action);
    const color = actionColor(def);
    const selected = selectedIds.includes(action.id);
    const running = !!runningIds?.has(action.id);
    const paused = pausedId === action.id;
    const failed = failedNodeId === action.id;
    const flashing = !!flash[action.id];
    const summary = safeSummary(def, action.params);
    const validationError = validateActionInstance(action, { macro: doc, info: script.info });
    const cardIssues = issueByNode.get(action.id) ?? [];
    const errorIssue = cardIssues.find((i) => i.level === 'error');
    const warnIssue = cardIssues.find((i) => i.level === 'warning');
    const hasError = !!validationError || !!errorIssue;
    const drop = dropIndicator?.id === action.id ? dropIndicator.where : null;
    const isDragging = draggingId === action.id;
    const nested = nestedPorts(def);
    const title = action.label?.trim() || def.title;
    void opts;

    const card = (
      <div
        className={cx(
          'step-card',
          selected && 'is-selected',
          running && 'is-running',
          paused && 'is-paused',
          failed && 'is-failed',
          flashing && 'is-new',
          !action.enabled && 'is-disabled',
          isDragging && 'is-dragging',
          hasError && 'has-error'
        )}
        data-step-id={action.id}
        draggable
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.setData('application/x-monomacro-move', action.id);
          e.dataTransfer.setData('text/plain', title);
          e.dataTransfer.effectAllowed = 'move';
          setDraggingId(action.id);
        }}
        onDragEnd={() => setDraggingId(null)}
        onClick={(e) => {
          e.stopPropagation();
          if (e.ctrlKey || e.metaKey || e.shiftKey) toggleSelect(action.id);
          else setSelection([action.id]);
        }}
        onDragOver={(e) => onCardDragOver(e, action.id)}
        onDrop={(e) => onCardDrop(e, action.id)}
      >
        <BreakpointButton nodeId={action.id} active={breakpoints.includes(action.id)} />
        <span className="step-handle" title="Drag to reorder — drop before, after or into a branch">
          <GripVertical size={14} />
        </span>
        <button
          type="button"
          className={cx('step-check', selected && 'checked')}
          title={selected ? 'Deselect step' : 'Select step (Ctrl+click also works)'}
          aria-label={selected ? 'Deselect step' : 'Select step'}
          aria-pressed={selected}
          onClick={(e) => {
            e.stopPropagation();
            toggleSelect(action.id);
          }}
        >
          {selected && <Check size={10} strokeWidth={3.2} />}
        </button>
        <span className="step-index" title="Step order">
          {orderMap.get(action.id) ?? '–'}
        </span>
        <span className="step-icon" style={{ color, background: `${color}16`, borderColor: `${color}3a` }}>
          <ActionGlyph icon={def.icon} size={15} />
        </span>
        <div className="step-main">
          <div className="step-title-row">
            <span className="step-title">{title}</span>
            {action.label?.trim() && <span className="step-orig">{def.title}</span>}
            {!action.enabled && <span className="badge badge-off">disabled</span>}
            {hasError && (
              <span className="step-flag step-flag-error" title={validationError ?? errorIssue?.message}>
                <AlertCircle size={12} />
              </span>
            )}
            {!hasError && warnIssue && (
              <span className="step-flag step-flag-warn" title={warnIssue.message}>
                <AlertTriangle size={12} />
              </span>
            )}
            {running && (
              <span className="step-running-tag">
                <span className="live-dot" />
                running
              </span>
            )}
            {paused && <span className="step-paused-tag">paused</span>}
            {failed && <span className="step-failed-tag">failed</span>}
          </div>
          <div className="step-summary" title={summary}>
            {summary}
          </div>
          {action.note?.trim() && <div className="step-note">{action.note}</div>}
        </div>
        <div className="step-actions">
          {isCall(action) && getScript(doc, callTarget(action)) && (
            <button
              type="button"
              className="icon-btn icon-btn-xs"
              title={`Open ${def.title}`}
              aria-label={`Open ${def.title}`}
              onClick={(e) => {
                e.stopPropagation();
                useEditorStore.getState().openScript(callTarget(action));
              }}
            >
              <SquareArrowOutUpRight size={13} />
            </button>
          )}
          <button
            type="button"
            className={cx('icon-btn icon-btn-xs', !action.enabled && 'is-warn')}
            title={action.enabled ? 'Disable step (skipped when running)' : 'Enable step'}
            onClick={(e) => {
              e.stopPropagation();
              toggleActionEnabled(action.id);
            }}
          >
            <Power size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-xs"
            title="Duplicate step (Ctrl+D)"
            onClick={(e) => {
              e.stopPropagation();
              duplicateSelection([action.id]);
            }}
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-xs danger-hover"
            title="Delete step (Delete)"
            onClick={(e) => {
              e.stopPropagation();
              requestDeleteNodes([action.id]);
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
    );

    const blockClass = cx('step-block', drop === 'before' && 'drop-before', drop === 'after' && 'drop-after', nested.length > 0 && 'has-branches');

    if (nested.length === 0) {
      return (
        <div key={node.id} className={blockClass}>
          {card}
        </div>
      );
    }

    return (
      <div key={node.id} className={blockClass}>
        {card}
        <div className="branch-list">
          {nested.map((port) => {
            const kids = node.children[port.id] ?? [];
            const branchSlot: SlotRef = { parentId: node.id, port: port.id };
            const isTarget = addTarget.parentId === node.id && addTarget.port === port.id;
            const pc = portColor(port.id);
            return (
              <div key={port.id} className={cx('branch', isTarget && 'is-target')} style={{ '--pc': pc } as CSSProperties}>
                <div className="branch-head" title={port.hint}>
                  <span className="branch-rail" />
                  <span className="branch-name">{port.label}</span>
                  <span className="branch-count">{kids.length === 0 ? 'empty' : pluralize(kids.length, 'step')}</span>
                  {isTarget && <span className="branch-target-flag">Library target</span>}
                </div>
                <div className="branch-chain">{renderChain(kids, branchSlot, {})}</div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  function renderGroup(group: MacroGroup, members: FlowNode[], slot: SlotRef | null, opts: { unlinked?: boolean }): ReactNode {
    // A collapsed group opens while the debugger is paused inside it.
    const memberIds = members.flatMap(collectSubtreeIds);
    const collapsed = !!group.collapsedSimple && !(pausedId && memberIds.includes(pausedId));
    const hiddenBreakpoints = collapsed ? memberIds.filter((id) => breakpoints.includes(id)).length : 0;
    const selected = selectedGroupId === group.id;
    return (
      <div
        key={`group:${group.id}:${members[0]?.id ?? 'empty'}`}
        className={cx('group-block', collapsed && 'is-collapsed', selected && 'is-selected')}
        style={{ '--gc': group.color } as CSSProperties}
      >
        <div
          className="group-head"
          title="Group — click to edit its title, colour and collapse settings"
          onClick={(e) => {
            e.stopPropagation();
            selectGroup(group.id);
          }}
        >
          <button
            type="button"
            className="group-toggle"
            title={collapsed ? 'Expand group' : 'Collapse group'}
            aria-expanded={!collapsed}
            onClick={(e) => {
              e.stopPropagation();
              toggleGroupCollapsed(group.id, !collapsed);
            }}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>
          <span className="group-bar" />
          <span className="group-title">{group.title}</span>
          <span className="group-count">
            {pluralize(members.length, 'step')}
            {collapsed ? ' hidden' : ''}
            {hiddenBreakpoints > 0 && ` · ${pluralize(hiddenBreakpoints, 'breakpoint')}`}
          </span>
          <span className="group-spacer" />
          <button
            type="button"
            className="group-btn"
            title="Ungroup — remove the group container and keep the steps"
            onClick={(e) => {
              e.stopPropagation();
              ungroupGroup(group.id);
            }}
          >
            <Ungroup size={12} />
            Ungroup
          </button>
        </div>
        {!collapsed && <div className="group-body">{members.map((n) => renderBlock(n, opts))}</div>}
      </div>
    );
  }

  function renderChain(chain: FlowNode[], slot: SlotRef | null, opts: { unlinked?: boolean; unlinkedIndex?: number } = {}): ReactNode {
    const items: ReactNode[] = [];
    let i = 0;
    while (i < chain.length) {
      const node = chain[i];
      const action = byId.get(node.id);
      if (!action) {
        i += 1;
        continue;
      }
      const group = action.groupId ? groupById.get(action.groupId) : undefined;
      if (group) {
        const start = i;
        while (i < chain.length) {
          const a = byId.get(chain[i].id);
          if (!a || a.groupId !== group.id) break;
          i += 1;
        }
        items.push(renderGroup(group, chain.slice(start, i), slot, opts));
        continue;
      }
      items.push(renderBlock(node, opts));
      i += 1;
    }

    if (slot) {
      const nested = slot.parentId !== null;
      items.push(renderSlotEnd(slot, chain.length, nested ? 'Add step to this branch' : 'Add step to the timeline'));
    } else if (chain.length > 0) {
      items.push(renderUnlinkedEnd(chain[chain.length - 1].id));
    }
    return items;
  }

  /* ------------------------------------------------------------------ */
  /* Layout                                                              */
  /* ------------------------------------------------------------------ */

  const isEmpty = macro.actions.length === 0;

  return (
    <div className="simple-editor">
      <div ref={scrollRef} className="timeline-scroll">
        <div
          className="timeline"
          onClick={(e) => {
            if (e.target === e.currentTarget) clearSelection();
          }}
        >
          <div className="timeline-top">
            <div className="timeline-top-row">
              <div className="timeline-title">
                <ListTree size={15} />
                <span>{isEntry ? 'Timeline' : script.info.name}</span>
              </div>
              <div className="timeline-meta">
                <span>{pluralize(macro.actions.length, 'step')}</span>
                <span className="meta-dot">·</span>
                <span title="Estimated duration of a full run">{isEntry ? estimateLabel(doc) : `~${formatMs(estimateScriptMs(doc, macro, new Set([scriptId])))}`}</span>
                <span className="meta-dot">·</span>
                <span>
                  {!isEntry
                    ? 'runs when called'
                    : macro.settings.repeat === 0
                    ? 'repeats until stopped'
                    : macro.settings.repeat === 1
                      ? 'runs once'
                      : `repeats ×${macro.settings.repeat}`}
                </span>
              </div>
            </div>
            {!isEmpty && (
              <div className="timeline-hint">
                Click or drag actions from the library. Drag the <GripVertical size={11} /> handle to reorder, tick cards to group them, and click a branch’s
                “Add step” bar to send new actions into that branch.
              </div>
            )}
          </div>

          {isEmpty ? (
            <div className="timeline-empty">
              <div className="timeline-empty-icon">
                <ListTree size={26} />
              </div>
              <h3>{isEntry ? 'This macro' : script.info.name} has no steps yet</h3>
              <p>Click an action in the library on the left, drag one into the timeline, or start from a common building block:</p>
              <div className="quick-grid">
                {QUICK_START.map((q) => {
                  const def = getDef(q.type);
                  const color = actionColor(def);
                  return (
                    <button
                      key={q.type}
                      type="button"
                      className="quick-tile"
                      onClick={(e) => {
                        e.stopPropagation();
                        useEditorStore.getState().addAction(q.type);
                      }}
                    >
                      <span className="quick-tile-icon" style={{ color, background: `${color}16`, borderColor: `${color}3a` }}>
                        <ActionGlyph icon={def.icon} size={15} />
                      </span>
                      <span className="quick-tile-text">
                        <strong>{def.title}</strong>
                        <span>{q.desc}</span>
                      </span>
                      <Plus size={14} className="quick-tile-plus" />
                    </button>
                  );
                })}
              </div>
              <div className="timeline-empty-or">
                <span>or</span>
              </div>
              <p className="timeline-empty-record">
                Hit <strong>Record</strong> in the toolbar and perform the task once — every click, move and key press becomes an editable step here.
              </p>
            </div>
          ) : (
            <div
              className="chain chain-entry"
              onClick={(e) => {
                if (e.target === e.currentTarget) clearSelection();
              }}
            >
              {renderChain(forest.entry, ENTRY_SLOT, {})}
            </div>
          )}

          {forest.unlinked.length > 0 && (
            <div className="unlinked-section">
              <div className="unlinked-head">
                <Unlink size={14} />
                <div>
                  <strong>
                    Unlinked chain{forest.unlinked.length > 1 ? 's' : ''}
                  </strong>
                  <span>
                    Not connected to the main timeline, so {forest.unlinked.length > 1 ? 'these steps' : 'this step'} won’t run. Drag{' '}
                    {forest.unlinked.length > 1 ? 'them' : 'it'} onto the timeline, or attach to the end.
                  </span>
                </div>
              </div>
              {forest.unlinked.map((chain, ui) => (
                <div key={ui} className="unlinked-chain">
                  <div className="unlinked-chain-head">
                    <span className="unlinked-chain-name">Chain {ui + 1}</span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        attachUnlinked(chain[0].id);
                      }}
                      title="Move this chain to the end of the main timeline so it runs"
                    >
                      <ArrowDownToLine size={12} />
                      Attach to timeline end
                    </button>
                  </div>
                  <div className="chain">{renderChain(chain, null, { unlinked: true, unlinkedIndex: ui })}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {recordActive && <RecordBar />}
    </div>
  );
}
