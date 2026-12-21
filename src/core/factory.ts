/** Macro factory, templates and validation helpers used when creating macros. */
import { registerBuiltinActions } from './actions';
import { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON } from './icons';
import { newId, nowIso } from './ids';
import { appendToEntry, createAction, insertNewAction, setActionPositions, type InsertTarget } from './ops';
import { computeAutoLayout } from './layout';
import type { ActionInstance, Macro } from './types';

registerBuiltinActions();

export type TemplateId = 'empty' | 'autoclicker' | 'lootgrabber' | 'afk';

export const TEMPLATES: Array<{ id: TemplateId; title: string; description: string }> = [
  { id: 'empty', title: 'Empty macro', description: 'Start from scratch with an empty timeline.' },
  { id: 'autoclicker', title: 'Auto Clicker', description: 'Repeats a left click 10 times with a short randomized pause.' },
  { id: 'lootgrabber', title: 'Loot & Branch Demo', description: 'Pixel-conditioned loop, If/Else branch, keys and logging. Coordinates are placeholders.' },
  { id: 'afk', title: 'AFK Tapper', description: 'Loops forever, tapping Space every 2 seconds (±0.5 s) until stopped.' }
];

export interface NewMacroInput {
  name?: string;
  description?: string;
  icon?: string;
  iconColor?: string;
  tags?: string[];
  folderId?: string | null;
  favorite?: boolean;
  template?: TemplateId;
}

export function createEmptyMacro(input: NewMacroInput = {}): Macro {
  const now = nowIso();
  return {
    id: newId('m'),
    name: input.name?.trim() || 'Untitled macro',
    description: input.description ?? '',
    icon: input.icon ?? DEFAULT_MACRO_ICON,
    iconColor: input.iconColor ?? DEFAULT_MACRO_COLOR,
    tags: input.tags ?? [],
    folderId: input.folderId ?? null,
    favorite: input.favorite ?? false,
    createdAt: now,
    updatedAt: now,
    settings: { repeat: 1, repeatDelayMs: 0 },
    actions: [],
    connections: [],
    groups: [],
    view: { advanced: { panX: 48, panY: 48, zoom: 1 } },
    stats: { runs: 0, lastRunAt: null, lastRunStatus: null }
  };
}

function withLayout(macro: Macro): Macro {
  return setActionPositions(macro, computeAutoLayout(macro));
}

function buildTemplateBody(macro: Macro, template: TemplateId): Macro {
  if (template === 'empty') return macro;

  if (template === 'autoclicker') {
    const loop = createAction('flow.loop', { params: { mode: 'count', count: 10, condition: { type: 'pixel', x: 0, y: 0, color: '#ffffff', tolerance: 10, chance: 50 }, maxIterations: 100_000, intervalMs: 40 } });
    let m = appendToEntry(macro, loop).macro;
    const body: InsertTarget = { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 };
    const click = createAction('mouse.click', { params: { button: 'left', count: 1, holdMs: 50, intervalMs: 80, moveFirst: false, x: 0, y: 0 } });
    const wait = createAction('flow.wait', { params: { ms: 120, jitterMs: 30 } });
    return appendToBody(m, body, [click, wait]);
  }

  if (template === 'lootgrabber') {
    const lootPoint = { type: 'pixel', x: 960, y: 540, color: '#e8c547', tolerance: 12, chance: 50 };
    const healthPoint = { type: 'pixel', x: 120, y: 80, color: '#d23c3c', tolerance: 15, chance: 50 };
    const loop = createAction('flow.loop', { params: { mode: 'while', count: 3, condition: lootPoint, maxIterations: 50, intervalMs: 100 } });
    let m = appendToEntry(macro, loop).macro;
    m = appendToBody(
      m,
      { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 },
      [createAction('key.press', { params: { key: 'E', holdMs: 60 } }), createAction('flow.wait', { params: { ms: 250, jitterMs: 0 } })]
    );
    const cond = createAction('flow.if', { params: { condition: healthPoint } });
    m = insertNewAction(m, { kind: 'after', nodeId: loop.id }, cond).macro;
    m = insertNewAction(m, { kind: 'slot', slot: { parentId: cond.id, port: 'true' }, index: 0 }, createAction('key.press', { params: { key: '1', holdMs: 50 } })).macro;
    m = insertNewAction(m, { kind: 'slot', slot: { parentId: cond.id, port: 'false' }, index: 0 }, createAction('key.press', { params: { key: '2', holdMs: 50 } })).macro;
    m = insertNewAction(m, { kind: 'after', nodeId: cond.id }, createAction('flow.log', { params: { message: 'Loot rotation finished', level: 'success' } })).macro;
    return m;
  }

  if (template === 'afk') {
    const loop = createAction('flow.loop', { params: { mode: 'infinite', count: 3, condition: { type: 'pixel', x: 0, y: 0, color: '#ffffff', tolerance: 10, chance: 50 }, maxIterations: 100_000, intervalMs: 0 } });
    let m = appendToEntry(macro, loop).macro;
    m = appendToBody(m, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 }, [
      createAction('key.press', { params: { key: 'Space', holdMs: 60 } }),
      createAction('flow.wait', { params: { ms: 2000, jitterMs: 500 } })
    ]);
    return m;
  }

  return macro;
}

/** Appends actions to the end of a chain slot, linking them in order. */
function appendToBody(macro: Macro, target: InsertTarget, actions: ActionInstance[]): Macro {
  let m = macro;
  for (const a of actions) {
    m = insertNewAction(m, target, a).macro;
    target = { kind: 'after', nodeId: a.id };
  }
  return m;
}

export function createMacroFromTemplate(template: TemplateId, input: NewMacroInput = {}): Macro {
  const base = createEmptyMacro({ ...input, description: input.description ?? '' });
  const built = buildTemplateBody(base, template);
  return { ...withLayout(built), updatedAt: nowIso() };
}

export { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON };
