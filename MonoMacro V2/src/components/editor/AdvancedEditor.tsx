/**
 * Advanced mode: interactive node canvas.
 *
 * Nodes are the same ActionInstances the Simple timeline edits; edges are the
 * `connections` of the macro. This component renders the graph, handles
 * selection, dragging (with optional grid snapping), port-to-port connecting,
 * panning, zooming, the minimap, auto layout and the node context menu.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRightToLine,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Grid3x3,
  Layers,
  Link2Off,
  Magnet,
  Map as MapIcon,
  Maximize,
  Minus,
  Plus,
  Power,
  Square,
  SquareArrowOutUpRight,
  Trash2,
  Ungroup,
  Unlink,
  Workflow,
  X
} from 'lucide-react';
import { getDef, incomingConnection, outgoingConnection, portLabel } from '@core/flow';
import { NODE_WIDTH, boundingBox, computeAutoLayout, inputPosition, nodeBounds, nodeGeometry, outputPosition, snapPos } from '@core/layout';
import { callTarget, getScript, isCall, stepDef } from '@core/project';
import { canConnect, connectPorts, disconnectConnection, setActionPositions, updateAction } from '@core/ops';
import type { ActionDefinition, ActionInstance, AdvancedView, Params, Vec2 } from '@core/types';
import { toast, useAppStore } from '../../stores/appStore';
import { sendDebugCommand, useBreakpoints, useDebugStore } from '../../stores/debugStore';
import { useEditorStore } from '../../stores/editorStore';
import { requestDeleteNodes, toggleActionEnabled } from '../../stores/editorActions';
import { useRunStore } from '../../stores/runStore';
import { cx } from '../../utils/format';
import { ActionGlyph, actionColor, portColor } from '../../utils/icons';
import { BreakpointButton } from './BreakpointButton';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.5;
const MINI_W = 220;
const MINI_H = 140;

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

/** Cubic bezier between a source port and a target input, flowing left to right. */
function edgePath(sx: number, sy: number, tx: number, ty: number): string {
  const dx = Math.max(40, Math.min(240, Math.abs(tx - sx) * 0.5));
  return `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
}

/** The bezier midpoint is the simple average of its endpoints (symmetric control points). */
function edgeMid(sx: number, sy: number, tx: number, ty: number): Vec2 {
  return { x: (sx + tx) / 2, y: (sy + ty) / 2 };
}

function zoomAround(v: AdvancedView, cx: number, cy: number, newZoom: number): AdvancedView {
  const zoom = clampZoom(newZoom);
  if (zoom === v.zoom) return v;
  const wx = (cx - v.panX) / v.zoom;
  const wy = (cy - v.panY) / v.zoom;
  return { panX: cx - wx * zoom, panY: cy - wy * zoom, zoom };
}

function persistView(v: AdvancedView): void {
  useEditorStore.getState().updateView({ panX: v.panX, panY: v.panY, zoom: Math.round(v.zoom * 1000) / 1000 });
}

function safeSummary(def: ActionDefinition, params: Params): string {
  try {
    return def.summary(params);
  } catch {
    return def.description;
  }
}

interface EdgeView {
  id: string;
  d: string;
  mid: Vec2;
  color: string;
  fromId: string;
  fromPort: string;
  toId: string;
}

interface Connecting {
  fromId: string;
  fromPort: string;
  x: number;
  y: number;
  hoverId: string | null;
}

interface CtxItem {
  label?: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  sep?: boolean;
  onClick?: () => void;
}

export function AdvancedEditor() {
  const doc = useEditorStore((s) => s.doc);
  const macro = useEditorStore((s) => s.macro);
  const selectedIds = useEditorStore((s) => s.selectedIds);
  const flash = useEditorStore((s) => s.flash);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const runInfo = useRunStore((s) => s.info);
  const activeNodes = useRunStore((s) => s.activeNodes);
  const pausedNodeId = useRunStore((s) => s.paused?.nodeId ?? null);
  const breakpoints = useBreakpoints(macro?.id);
  const finishedRun = useRunStore((s) => s.finished);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [canvasSize, setCanvasSize] = useState({ w: 1200, h: 700 });

  const [view, setViewState] = useState<AdvancedView>(() => (macro ? { ...macro.view.advanced } : { panX: 48, panY: 48, zoom: 1 }));
  const viewRef = useRef(view);
  const applyView = (next: AdvancedView): void => {
    viewRef.current = next;
    setViewState(next);
  };

  const [connecting, setConnecting] = useState<Connecting | null>(null);
  const connectingRef = useRef<Connecting | null>(null);
  const dragRef = useRef(false);
  const panRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null);

  /* ---- Keep the local view in sync with the stored view (undo/redo, reload) ---- */
  const sv = macro?.view.advanced;
  const svx = sv?.panX ?? 0;
  const svy = sv?.panY ?? 0;
  const svz = sv?.zoom ?? 1;
  useEffect(() => {
    if (!macro || dragRef.current || panRef.current) return;
    const cur = viewRef.current;
    if (cur.panX === svx && cur.panY === svy && cur.zoom === svz) return;
    applyView({ panX: svx, panY: svy, zoom: svz });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [svx, svy, svz, macro?.id]);

  /* ---- Canvas size (for fitting / minimap viewport) ---- */
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const update = (): void => {
      setCanvasSize((prev) => (prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ---- Wheel zoom (non-passive listener so the page never scrolls) ---- */
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    let idle: number | null = null;
    const onWheel = (e: WheelEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.adv-minimap') || target?.closest('.ctx-menu')) return;
      if (useAppStore.getState().confirm) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const raw = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
      const dy = Math.max(-420, Math.min(420, raw));
      const factor = Math.exp(-dy * 0.0014);
      applyView(zoomAround(viewRef.current, cx, cy, viewRef.current.zoom * factor));
      if (idle) window.clearTimeout(idle);
      idle = window.setTimeout(() => {
        idle = null;
        if (!connectingRef.current && !dragRef.current && !panRef.current) persistView(viewRef.current);
      }, 240);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (idle) window.clearTimeout(idle);
    };
  }, []);

  /* ---- Reveal-step requests from the inspector / issues list ---- */
  useEffect(() => {
    const onReveal = (ev: Event): void => {
      const id = (ev as CustomEvent<string>).detail;
      const cur = useEditorStore.getState().macro;
      const a = cur?.actions.find((x) => x.id === id);
      const el = canvasRef.current;
      if (!a || !el) return;
      const v = viewRef.current;
      const geo = nodeGeometry(a);
      const cx = a.pos.x + geo.width / 2;
      const cy = a.pos.y + geo.height / 2;
      const next = { panX: el.clientWidth / 2 - cx * v.zoom, panY: el.clientHeight / 2 - cy * v.zoom, zoom: v.zoom };
      applyView(next);
      persistView(next);
    };
    window.addEventListener('mm:reveal-node', onReveal);
    return () => window.removeEventListener('mm:reveal-node', onReveal);
  }, []);

  /* ---- Bring the step the debugger is paused at into view (without storing the view) ---- */
  useEffect(() => {
    const focus = (id: string): void => {
      const a = useEditorStore.getState().macro?.actions.find((x) => x.id === id);
      const el = canvasRef.current;
      if (!a || !el || dragRef.current || panRef.current || connectingRef.current) return;
      const v = viewRef.current;
      const b = nodeBounds(a);
      const left = b.x * v.zoom + v.panX;
      const top = b.y * v.zoom + v.panY;
      const visible = left >= 0 && top >= 0 && left + b.width * v.zoom <= el.clientWidth && top + b.height * v.zoom <= el.clientHeight;
      if (visible) return;
      applyView({
        panX: el.clientWidth / 2 - (b.x + b.width / 2) * v.zoom,
        panY: el.clientHeight / 2 - (b.y + b.height / 2) * v.zoom,
        zoom: v.zoom
      });
    };
    const onFocus = (ev: Event): void => focus((ev as CustomEvent<string>).detail);
    // Also when this editor is opened while a run is already paused.
    const current = useRunStore.getState().paused;
    if (current) focus(current.nodeId);
    window.addEventListener('mm:debug-focus', onFocus);
    return () => window.removeEventListener('mm:debug-focus', onFocus);
  }, []);

  /* ---- Context menu: close on outside press / Escape / blur ---- */
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: PointerEvent): void => {
      if (!(e.target as HTMLElement | null)?.closest('.ctx-menu')) setContextMenu(null);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setContextMenu(null);
      }
    };
    const close = (): void => setContextMenu(null);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [contextMenu]);

  /* ---- Derived data ---- */
  const sortedActions = useMemo(() => (macro ? [...macro.actions].sort((a, b) => a.order - b.order) : []), [macro]);
  const byId = useMemo(() => new Map((macro?.actions ?? []).map((a) => [a.id, a])), [macro]);
  const groupById = useMemo(() => new Map((macro?.groups ?? []).map((g) => [g.id, g])), [macro]);

  const edges = useMemo<EdgeView[]>(() => {
    if (!macro) return [];
    const map = new Map(macro.actions.map((a) => [a.id, a]));
    const list: EdgeView[] = [];
    for (const c of macro.connections) {
      const from = map.get(c.from);
      const to = map.get(c.to);
      if (!from || !to) continue;
      const s = outputPosition(from, c.fromPort);
      if (!s) continue;
      const t = inputPosition(to);
      list.push({
        id: c.id,
        d: edgePath(s.x, s.y, t.x, t.y),
        mid: edgeMid(s.x, s.y, t.x, t.y),
        color: portColor(c.fromPort),
        fromId: c.from,
        fromPort: c.fromPort,
        toId: c.to
      });
    }
    return list;
  }, [macro]);

  const minimap = useMemo(() => {
    if (!macro || macro.actions.length === 0) return null;
    const bb = boundingBox(macro.actions);
    if (!bb) return null;
    const vp = { x: -view.panX / view.zoom, y: -view.panY / view.zoom, w: canvasSize.w / view.zoom, h: canvasSize.h / view.zoom };
    const pad = 80;
    const minX = Math.min(bb.x, vp.x) - pad;
    const minY = Math.min(bb.y, vp.y) - pad;
    const maxX = Math.max(bb.x + bb.width, vp.x + vp.w) + pad;
    const maxY = Math.max(bb.y + bb.height, vp.y + vp.h) + pad;
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const scale = Math.min(MINI_W / w, MINI_H / h);
    const offX = (MINI_W - w * scale) / 2;
    const offY = (MINI_H - h * scale) / 2;
    return {
      minX,
      minY,
      scale,
      offX,
      offY,
      nodes: macro.actions.map((a) => {
        const b = nodeBounds(a);
        const color = actionColor(getDef(a.type));
        return {
          id: a.id,
          x: offX + (b.x - minX) * scale,
          y: offY + (b.y - minY) * scale,
          w: Math.max(3, b.width * scale),
          h: Math.max(2, b.height * scale),
          color,
          selected: selectedIds.includes(a.id)
        };
      }),
      viewport: {
        x: offX + (vp.x - minX) * scale,
        y: offY + (vp.y - minY) * scale,
        w: vp.w * scale,
        h: vp.h * scale
      }
    };
  }, [macro, view, canvasSize, selectedIds]);

  if (!macro || !doc) return null;

  const runningHere = runInfo?.macroId === macro.id;
  const pausedId = runningHere ? pausedNodeId : null;
  const runningIds = runningHere && !pausedId ? activeNodes : null;
  const failedNodeId =
    finishedRun && finishedRun.macroId === macro.id && finishedRun.result.status === 'error' ? (finishedRun.result.failedNodeId ?? null) : null;

  /* ------------------------------------------------------------------ */
  /* View commands                                                       */
  /* ------------------------------------------------------------------ */

  const fitToContent = (actions?: ActionInstance[]): void => {
    const el = canvasRef.current;
    if (!el) return;
    const cur = useEditorStore.getState().macro;
    const list = actions ?? cur?.actions ?? [];
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const bb = boundingBox(list);
    let next: AdvancedView;
    if (!bb) {
      next = { panX: 48, panY: 48, zoom: 1 };
    } else {
      const zoom = clampZoom(Math.min(1.15, (cw - 140) / Math.max(1, bb.width), (ch - 140) / Math.max(1, bb.height)));
      next = {
        panX: (cw - bb.width * zoom) / 2 - bb.x * zoom,
        panY: (ch - bb.height * zoom) / 2 - bb.y * zoom,
        zoom: Math.round(zoom * 1000) / 1000
      };
    }
    applyView(next);
    persistView(next);
  };

  const zoomBy = (factor: number): void => {
    const el = canvasRef.current;
    if (!el) return;
    const next = zoomAround(viewRef.current, el.clientWidth / 2, el.clientHeight / 2, viewRef.current.zoom * factor);
    applyView(next);
    persistView(next);
  };

  const zoomTo = (zoom: number): void => {
    const el = canvasRef.current;
    if (!el) return;
    const next = zoomAround(viewRef.current, el.clientWidth / 2, el.clientHeight / 2, zoom);
    applyView(next);
    persistView(next);
  };

  const applyAutoLayout = (): void => {
    const st = useEditorStore.getState();
    const cur = st.macro;
    if (!cur) return;
    if (cur.actions.length === 0) {
      toast('info', 'Nothing to arrange', 'Add some steps first.');
      return;
    }
    const positions = computeAutoLayout(cur);
    st.mutate((m) => setActionPositions(m, positions), { history: true });
    const after = useEditorStore.getState().macro;
    fitToContent(after?.actions);
    toast('info', 'Auto layout applied', 'Steps flow top-to-bottom with branches to the right. Ctrl+Z restores the previous positions.');
  };

  /* ------------------------------------------------------------------ */
  /* Canvas pan / background click                                       */
  /* ------------------------------------------------------------------ */

  const onCanvasPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    if (target.closest('.adv-node') || target.closest('.adv-toolbar') || target.closest('.adv-minimap') || target.closest('.edge-delete')) return;
    if (e.button !== 0 && e.button !== 1) return;
    if (connectingRef.current) return;
    setContextMenu(null);

    const startX = e.clientX;
    const startY = e.clientY;
    const base = { ...viewRef.current };
    let moved = false;
    panRef.current = true;

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved) {
        if (Math.hypot(dx, dy) < 3) return;
        moved = true;
        setPanning(true);
      }
      applyView({ panX: base.panX + dx, panY: base.panY + dy, zoom: base.zoom });
    };
    const finish = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      panRef.current = false;
      setPanning(false);
      if (moved) persistView(viewRef.current);
      else useEditorStore.getState().clearSelection();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  /* ------------------------------------------------------------------ */
  /* Node dragging                                                       */
  /* ------------------------------------------------------------------ */

  const onNodePointerDown = (e: ReactPointerEvent<HTMLDivElement>, action: ActionInstance): void => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('.adv-port') || target.closest('button')) return;
    e.stopPropagation();
    setContextMenu(null);

    const st = useEditorStore.getState();
    const cur = st.macro;
    if (!cur) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      st.toggleSelect(action.id);
      return;
    }
    let dragIds: string[];
    if (!st.selectedIds.includes(action.id)) {
      st.setSelection([action.id]);
      dragIds = [action.id];
    } else {
      dragIds = st.selectedIds.filter((id) => cur.actions.some((a) => a.id === id));
      if (dragIds.length === 0) dragIds = [action.id];
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const zoom = viewRef.current.zoom;
    const s = useAppStore.getState().settings;
    const snapGrid = s.snapToGrid ? s.gridSize : 0;
    const origins = new Map<string, Vec2>();
    for (const id of dragIds) {
      const a = cur.actions.find((x) => x.id === id);
      if (a) origins.set(id, { ...a.pos });
    }
    let started = false;
    dragRef.current = true;

    const onMove = (ev: PointerEvent): void => {
      const dxs = ev.clientX - startX;
      const dys = ev.clientY - startY;
      if (!started) {
        if (Math.hypot(dxs, dys) < 3) return;
        started = true;
        useEditorStore.getState().beginGesture();
      }
      const dx = dxs / zoom;
      const dy = dys / zoom;
      const positions: Record<string, Vec2> = {};
      for (const [id, o] of origins) {
        const p = { x: o.x + dx, y: o.y + dy };
        positions[id] = snapGrid > 0 ? snapPos(p, snapGrid) : { x: Math.round(p.x), y: Math.round(p.y) };
      }
      useEditorStore.getState().mutate((m) => setActionPositions(m, positions), { history: false });
    };
    const finish = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      dragRef.current = false;
      if (started) useEditorStore.getState().endGesture();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  /* ------------------------------------------------------------------ */
  /* Connections                                                         */
  /* ------------------------------------------------------------------ */

  const onPortPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, action: ActionInstance, portId: string): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setContextMenu(null);
    const from = outputPosition(action, portId);
    if (!from || !useEditorStore.getState().macro) return;

    const initial: Connecting = { fromId: action.id, fromPort: portId, x: from.x, y: from.y, hoverId: null };
    connectingRef.current = initial;
    setConnecting(initial);

    const toWorld = (clientX: number, clientY: number): Vec2 => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const v = viewRef.current;
      return { x: (clientX - (rect?.left ?? 0) - v.panX) / v.zoom, y: (clientY - (rect?.top ?? 0) - v.panY) / v.zoom };
    };
    const findTarget = (clientX: number, clientY: number): string | null => {
      const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
      const nodeEl = el?.closest('[data-node-id]') as HTMLElement | null;
      const id = nodeEl?.dataset.nodeId ?? null;
      if (!id || id === action.id) return null;
      const m = useEditorStore.getState().macro;
      if (!m) return null;
      return canConnect(m, action.id, portId, id) === null ? id : null;
    };
    const update = (clientX: number, clientY: number): void => {
      const w = toWorld(clientX, clientY);
      const hoverId = findTarget(clientX, clientY);
      const next: Connecting = { fromId: action.id, fromPort: portId, x: w.x, y: w.y, hoverId };
      connectingRef.current = next;
      setConnecting(next);
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
    };
    const cancel = (): void => {
      cleanup();
      connectingRef.current = null;
      setConnecting(null);
    };
    const onCancel = (): void => cancel();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    };
    const onMove = (ev: PointerEvent): void => update(ev.clientX, ev.clientY);
    const onUp = (ev: PointerEvent): void => {
      cleanup();
      const hoverId = findTarget(ev.clientX, ev.clientY);
      connectingRef.current = null;
      setConnecting(null);
      if (!hoverId) return;
      const m = useEditorStore.getState().macro;
      if (!m) return;
      const err = canConnect(m, action.id, portId, hoverId);
      if (err) {
        toast('warn', 'Cannot connect', err);
        return;
      }
      const prevOut = outgoingConnection(m, action.id, portId);
      const prevIn = incomingConnection(m, hoverId);
      const res = connectPorts(m, action.id, portId, hoverId);
      if (!res.ok) {
        toast('error', 'Could not connect', res.error ?? 'Unknown error.');
        return;
      }
      useEditorStore.getState().mutate(() => res.macro);
      const notes: string[] = [];
      if (prevOut && prevOut.to !== hoverId) notes.push('The chain that followed this exit is now unlinked.');
      if (prevIn && !(prevIn.from === action.id && prevIn.fromPort === portId)) notes.push('The target step was moved here from its previous position.');
      if (notes.length > 0) toast('info', 'Connected', notes.join(' '));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  };

  const disconnectEdge = (connectionId: string): void => {
    const st = useEditorStore.getState();
    const cur = st.macro;
    if (!cur) return;
    const next = disconnectConnection(cur, connectionId);
    if (next === cur) return;
    st.mutate(() => next);
    toast('info', 'Disconnected', 'The downstream chain is now unlinked and will not run until you connect it again.');
  };

  const toggleCollapse = (action: ActionInstance): void => {
    useEditorStore.getState().mutate((m) => updateAction(m, action.id, { collapsed: !action.collapsed }), { history: true });
  };

  /* ------------------------------------------------------------------ */
  /* Context menu                                                        */
  /* ------------------------------------------------------------------ */

  const onNodeContextMenu = (e: ReactMouseEvent<HTMLDivElement>, action: ActionInstance): void => {
    e.preventDefault();
    e.stopPropagation();
    const st = useEditorStore.getState();
    if (!st.selectedIds.includes(action.id)) st.setSelection([action.id]);
    const x = Math.min(e.clientX, window.innerWidth - 236);
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - 40));
    setContextMenu({ x, y, nodeId: action.id });
  };

  /* ------------------------------------------------------------------ */
  /* Mini map                                                            */
  /* ------------------------------------------------------------------ */

  const onMinimapPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || !minimap) return;
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget;
    const mini = minimap;
    const moveTo = (clientX: number, clientY: number): void => {
      const rect = el.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const wx = (mx - mini.offX) / mini.scale + mini.minX;
      const wy = (my - mini.offY) / mini.scale + mini.minY;
      const v = viewRef.current;
      applyView({ panX: canvasSize.w / 2 - wx * v.zoom, panY: canvasSize.h / 2 - wy * v.zoom, zoom: v.zoom });
    };
    moveTo(e.clientX, e.clientY);
    const onMove = (ev: PointerEvent): void => moveTo(ev.clientX, ev.clientY);
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      persistView(viewRef.current);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  /* ------------------------------------------------------------------ */
  /* Library drag & drop onto the canvas                                 */
  /* ------------------------------------------------------------------ */

  const onCanvasDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (Array.from(e.dataTransfer.types).includes('application/x-monomacro-action')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const onCanvasDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!Array.from(e.dataTransfer.types).includes('application/x-monomacro-action')) return;
    e.preventDefault();
    const type = e.dataTransfer.getData('application/x-monomacro-action');
    if (!type) return;
    const el = canvasRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const v = viewRef.current;
    const wx = (e.clientX - rect.left - v.panX) / v.zoom;
    const wy = (e.clientY - rect.top - v.panY) / v.zoom;
    let pos: Vec2 = { x: wx - NODE_WIDTH / 2, y: wy - 24 };
    const s = useAppStore.getState().settings;
    if (s.snapToGrid) pos = snapPos(pos, s.gridSize);
    useEditorStore.getState().addUnlinked(type, pos);
    toast('info', 'Node added to the canvas', 'It is not connected yet — drag from an exit port to another node’s input to wire it up.');
  };

  /* ------------------------------------------------------------------ */
  /* Context menu items                                                  */
  /* ------------------------------------------------------------------ */

  let ctxNode: ActionInstance | undefined;
  let ctxItems: CtxItem[] = [];
  if (contextMenu) {
    const action = byId.get(contextMenu.nodeId);
    if (action) {
      ctxNode = action;
      const def = getDef(action.type);
      const incoming = incomingConnection(macro, action.id);
      const outgoing = macro.connections.filter((c) => c.from === action.id);
      const deleteIds = selectedIds.includes(action.id) ? selectedIds.filter((id) => byId.has(id)) : [action.id];
      if (isCall(action) && getScript(doc, callTarget(action))) {
        ctxItems.push({
          label: `Open “${stepDef(doc, action).title}”`,
          icon: <SquareArrowOutUpRight size={14} />,
          onClick: () => useEditorStore.getState().openScript(callTarget(action))
        });
      }
      ctxItems.push({
        label: action.collapsed ? 'Expand node' : 'Collapse node',
        icon: action.collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />,
        onClick: () => toggleCollapse(action)
      });
      ctxItems.push({
        label: 'Duplicate',
        icon: <Copy size={14} />,
        hint: 'Ctrl+D',
        onClick: () => useEditorStore.getState().duplicateSelection(deleteIds)
      });
      ctxItems.push({ sep: true });
      ctxItems.push({
        label: 'Disconnect incoming',
        icon: <Unlink size={14} />,
        disabled: !incoming,
        onClick: () => incoming && disconnectEdge(incoming.id)
      });
      if (outgoing.length === 0) {
        ctxItems.push({ label: 'No outgoing links', icon: <Link2Off size={14} />, disabled: true });
      } else {
        for (const c of outgoing) {
          ctxItems.push({
            label: `Disconnect “${portLabel(def, c.fromPort)}”`,
            icon: <Unlink size={14} />,
            onClick: () => disconnectEdge(c.id)
          });
        }
      }
      ctxItems.push({ sep: true });
      ctxItems.push({
        label: breakpoints.includes(action.id) ? 'Remove breakpoint' : 'Set breakpoint',
        icon: <Square size={14} />,
        hint: 'B',
        onClick: () => useDebugStore.getState().toggle([action.id])
      });
      if (pausedId) {
        ctxItems.push({
          label: 'Run to this step',
          icon: <ArrowRightToLine size={14} />,
          onClick: () => sendDebugCommand({ type: 'run-to', nodeId: action.id })
        });
      }
      ctxItems.push({
        label: action.enabled ? 'Disable step' : 'Enable step',
        icon: <Power size={14} />,
        onClick: () => toggleActionEnabled(action.id)
      });
      if (action.groupId) {
        const gid = action.groupId;
        ctxItems.push({
          label: 'Remove from group',
          icon: <Ungroup size={14} />,
          onClick: () => {
            useEditorStore.getState().mutate((m) => {
              const actions = m.actions.map((a) => (a.id === action.id ? { ...a, groupId: null } : a));
              const used = new Set(actions.map((a) => a.groupId).filter(Boolean));
              return { ...m, actions, groups: m.groups.filter((g) => used.has(g.id)) };
            });
            if (useEditorStore.getState().selectedGroupId === gid) useEditorStore.getState().selectGroup(null);
          }
        });
      }
      ctxItems.push({ sep: true });
      ctxItems.push({
        label: deleteIds.length > 1 ? `Delete ${deleteIds.length} steps` : 'Delete step',
        icon: <Trash2 size={14} />,
        danger: true,
        onClick: () => requestDeleteNodes(deleteIds)
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Geometry helpers for render                                         */
  /* ------------------------------------------------------------------ */

  const worldStyle: CSSProperties = {
    transform: `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`
  };

  let gridBackground: string | undefined;
  let gridBackgroundSize: string | undefined;
  if (settings.showGrid) {
    let g = settings.gridSize * view.zoom;
    while (g > 0 && g < 11) g *= 2;
    gridBackground = 'radial-gradient(circle, var(--grid-dot) 1px, transparent 1.4px)';
    gridBackgroundSize = `${g}px ${g}px`;
  }

  // Temporary connection line.
  let tempPath: string | null = null;
  if (connecting) {
    const from = byId.get(connecting.fromId);
    const fromPos = from ? outputPosition(from, connecting.fromPort) : null;
    if (fromPos) {
      let tx = connecting.x;
      let ty = connecting.y;
      if (connecting.hoverId) {
        const target = byId.get(connecting.hoverId);
        if (target) {
          const p = inputPosition(target);
          tx = p.x;
          ty = p.y;
        }
      }
      tempPath = edgePath(fromPos.x, fromPos.y, tx, ty);
    }
  }

  const ctxHeight = 46 + ctxItems.reduce((n, it) => n + (it.sep ? 9 : 30), 0);

  return (
    <div className={cx('advanced-editor', panning && 'is-panning')}>
      <div
        ref={canvasRef}
        className={cx('adv-canvas', connecting && 'is-connecting')}
        style={gridBackground ? { backgroundImage: gridBackground, backgroundSize: gridBackgroundSize, backgroundPosition: `${view.panX}px ${view.panY}px` } : undefined}
        onPointerDown={onCanvasPointerDown}
        onContextMenu={(e) => {
          e.preventDefault();
          setContextMenu(null);
        }}
        onDragOver={onCanvasDragOver}
        onDrop={onCanvasDrop}
      >
        <div className="adv-world" style={worldStyle}>
          <svg className="adv-edges" width="1" height="1" aria-hidden="true">
            {edges.map((edge) => (
              <g key={edge.id}>
                <path className="edge-line" d={edge.d} style={{ stroke: edge.color }} />
                <path
                  className="edge-hit"
                  d={edge.d}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => useEditorStore.getState().setSelection([edge.toId])}
                >
                  <title>Click to select the target step</title>
                </path>
              </g>
            ))}
            {tempPath && connecting && (
              <path
                className={cx('edge-temp', connecting.hoverId && 'is-valid')}
                d={tempPath}
                style={{ stroke: portColor(connecting.fromPort) }}
              />
            )}
          </svg>

          {edges.map((edge) => (
            <button
              key={edge.id}
              type="button"
              className="edge-delete"
              style={{ left: edge.mid.x, top: edge.mid.y }}
              title="Disconnect this link — the steps after it become an unlinked chain"
              aria-label="Disconnect link"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                disconnectEdge(edge.id);
              }}
            >
              <X size={10} strokeWidth={3} />
            </button>
          ))}

          {sortedActions.map((action) => {
            const def = stepDef(doc, action);
            const geo = nodeGeometry(action);
            const color = actionColor(def);
            const selected = selectedIds.includes(action.id);
            const running = !!runningIds?.has(action.id);
            const paused = pausedId === action.id;
            const failed = failedNodeId === action.id;
            const flashing = !!flash[action.id];
            const targetOk = connecting?.hoverId === action.id;
            const collapsed = !!action.collapsed;
            const group = action.groupId ? groupById.get(action.groupId) : undefined;
            const title = action.label?.trim() || def.title;
            const summary = safeSummary(def, action.params);
            const rowH = collapsed ? 22 : 24;

            const nodeStyle = {
              left: action.pos.x,
              top: action.pos.y,
              width: geo.width,
              height: geo.height,
              '--node-color': color,
              '--group-color': group?.color
            } as CSSProperties;

            return (
              <div
                key={action.id}
                className={cx(
                  'adv-node',
                  selected && 'is-selected',
                  running && 'is-running',
                  paused && 'is-paused',
                  failed && 'is-failed',
                  flashing && 'is-new',
                  !action.enabled && 'is-disabled',
                  collapsed && 'is-collapsed',
                  targetOk && 'is-connect-target',
                  group && 'has-group'
                )}
                style={nodeStyle}
                data-node-id={action.id}
                onPointerDown={(e) => onNodePointerDown(e, action)}
                onContextMenu={(e) => onNodeContextMenu(e, action)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  useEditorStore.getState().duplicateSelection([action.id]);
                }}
              >
                <div className="adv-node-head">
                  <span className="adv-node-icon" style={{ color, background: `${color}18`, borderColor: `${color}3a` }}>
                    <ActionGlyph icon={def.icon} size={13} />
                  </span>
                  <span className="adv-node-title" title={title}>
                    {title}
                  </span>
                  {group && <span className="adv-node-groupdot" style={{ background: group.color }} title={`Group: ${group.title}`} />}
                  {running && <span className="adv-node-live live-dot" title="Running" />}
                  {paused && <span className="step-paused-tag">paused</span>}
                  <BreakpointButton nodeId={action.id} active={breakpoints.includes(action.id)} />
                  <button
                    type="button"
                    className="adv-node-collapse"
                    title={collapsed ? 'Show summary and exits' : 'Collapse node'}
                    aria-label={collapsed ? 'Expand node' : 'Collapse node'}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCollapse(action);
                    }}
                  >
                    {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                  </button>
                </div>

                {!collapsed && (
                  <div className="adv-node-summary" title={summary}>
                    {summary.trim() ? summary : 'No parameters'}
                  </div>
                )}

                {def.outputs.map((port, i) => (
                  <div key={port.id} className="adv-node-port-row" style={{ height: rowH }}>
                    <span className="adv-node-port-dot" style={{ background: portColor(port.id) }} />
                    <span className="adv-node-port-label">{port.label}</span>
                    {port.nested && <span className="adv-node-port-tag">branch</span>}
                    <span className="adv-node-port-index">{i + 1}</span>
                  </div>
                ))}

                <span className="adv-port adv-port-in" title="Input" />

                {def.outputs.map((port, i) => {
                  const y = 30 + (collapsed ? 0 : 26) + i * rowH + rowH / 2;
                  return (
                    <button
                      key={port.id}
                      type="button"
                      className={cx('adv-port', 'adv-port-out', connecting?.fromId === action.id && connecting.fromPort === port.id && 'is-active')}
                      style={{ top: y - 7, background: portColor(port.id) }}
                      title={`${port.label} — drag to another node’s input to connect${port.hint ? `\n${port.hint}` : ''}`}
                      aria-label={`${port.label} output port`}
                      data-port={port.id}
                      onPointerDown={(e) => onPortPointerDown(e, action, port.id)}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* Floating toolbar */}
        <div className="adv-toolbar" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" className="adv-tool" onClick={applyAutoLayout} title="Auto layout — arrange all nodes neatly (undoable)">
            <Crosshair size={14} />
            <span>Auto layout</span>
          </button>
          <button type="button" className="adv-tool adv-tool-icon" onClick={() => fitToContent()} title="Fit all nodes in view">
            <Maximize size={14} />
          </button>
          <span className="adv-tool-sep" />
          <button type="button" className="adv-tool adv-tool-icon" onClick={() => zoomBy(1 / 1.2)} title="Zoom out">
            <Minus size={14} />
          </button>
          <button type="button" className="adv-tool adv-zoom-label" onClick={() => zoomTo(1)} title="Reset zoom to 100%">
            {Math.round(view.zoom * 100)}%
          </button>
          <button type="button" className="adv-tool adv-tool-icon" onClick={() => zoomBy(1.2)} title="Zoom in">
            <Plus size={14} />
          </button>
          <span className="adv-tool-sep" />
          <button
            type="button"
            className={cx('adv-tool adv-tool-icon', settings.snapToGrid && 'is-on')}
            onClick={() => void updateSettings({ snapToGrid: !settings.snapToGrid })}
            title={`Snap to grid: ${settings.snapToGrid ? 'on' : 'off'} (click to toggle)`}
            aria-pressed={settings.snapToGrid}
          >
            <Magnet size={14} />
          </button>
          <button
            type="button"
            className={cx('adv-tool adv-tool-icon', settings.showGrid && 'is-on')}
            onClick={() => void updateSettings({ showGrid: !settings.showGrid })}
            title={`Grid background: ${settings.showGrid ? 'on' : 'off'} (click to toggle)`}
            aria-pressed={settings.showGrid}
          >
            <Grid3x3 size={14} />
          </button>
          <button
            type="button"
            className={cx('adv-tool adv-tool-icon', settings.showMinimap && 'is-on')}
            onClick={() => void updateSettings({ showMinimap: !settings.showMinimap })}
            title={`Minimap: ${settings.showMinimap ? 'on' : 'off'} (click to toggle)`}
            aria-pressed={settings.showMinimap}
          >
            <MapIcon size={14} />
          </button>
        </div>

        {sortedActions.length === 0 && (
          <div className="adv-empty">
            <span className="adv-empty-icon">
              <Workflow size={28} />
            </span>
            <h3>The canvas is empty</h3>
            <p>
              Click an action in the library to add it to the timeline, or <strong>drag an action anywhere onto the canvas</strong> to place a free node.
              Then drag from an exit port (right side of a node) to another node’s input (left side) to connect them.
            </p>
          </div>
        )}

        {connecting && (
          <div className="adv-connect-hint">
            {connecting.hoverId ? 'Release to connect' : 'Drop on another node to connect · Esc cancels'}
          </div>
        )}

        {settings.showMinimap && minimap && (
          <div className="adv-minimap" style={{ width: MINI_W, height: MINI_H }} title="Click or drag to move the view" onPointerDown={onMinimapPointerDown}>
            <div className="adv-minimap-label">Minimap</div>
            {minimap.nodes.map((n) => (
              <span
                key={n.id}
                className={cx('adv-minimap-node', n.selected && 'is-selected')}
                style={{ left: n.x, top: n.y, width: n.w, height: n.h, background: n.color }}
              />
            ))}
            <span className="adv-minimap-view" style={{ left: minimap.viewport.x, top: minimap.viewport.y, width: minimap.viewport.w, height: minimap.viewport.h }} />
          </div>
        )}

        <div className="adv-hint">
          <Layers size={12} />
          <span>
            Drag nodes to move · scroll to zoom · drag empty space to pan · drag ports to connect · hover a link and click × to disconnect · double-click a
            node to duplicate
          </span>
        </div>
      </div>

      {contextMenu &&
        ctxNode &&
        createPortal(
          <div
            className="ctx-menu"
            style={{ left: contextMenu.x, top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - ctxHeight - 8)), width: 226 }}
            role="menu"
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="ctx-title">
              <span className="ctx-title-dot" style={{ background: actionColor(getDef(ctxNode.type)) }} />
              <span>{ctxNode.label?.trim() || stepDef(doc, ctxNode).title}</span>
            </div>
            {ctxItems.map((item, i) =>
              item.sep ? (
                <div key={`sep-${i}`} className="ctx-sep" />
              ) : (
                <button
                  key={`item-${i}`}
                  type="button"
                  role="menuitem"
                  className={cx('ctx-item', item.danger && 'danger')}
                  disabled={item.disabled}
                  onClick={() => {
                    setContextMenu(null);
                    item.onClick?.();
                  }}
                >
                  {item.icon && <span className="ctx-item-icon">{item.icon}</span>}
                  <span className="ctx-item-label">{item.label}</span>
                  {item.hint && <span className="ctx-item-hint">{item.hint}</span>}
                </button>
              )
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
