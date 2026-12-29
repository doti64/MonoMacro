import { describe, expect, it } from 'vitest';
import { createEmptyMacro } from '@core/factory';
import { getDef, parseFlow } from '@core/flow';
import { appendToEntry, copyBlocks, createAction, insertNewAction, pasteBlocks, shiftNode, type InsertTarget } from '@core/ops';
import { formatRunLog, runLogFileName } from '@core/runLog';
import type { Macro, Params } from '@core/types';

function add(macro: Macro, type: string, params: Params = {}, target?: InsertTarget): { macro: Macro; id: string } {
  const action = createAction(type, { params: { ...getDef(type).defaults(), ...params } });
  return target ? insertNewAction(macro, target, action) : appendToEntry(macro, action);
}

/** wait(1) → loop×2 [ wait(2) ] → wait(3) */
function sample(): { macro: Macro; first: string; loop: string; inner: string; last: string } {
  const a = add(createEmptyMacro(), 'flow.wait', { ms: 1 });
  const b = add(a.macro, 'flow.loop', { mode: 'count', count: 2, intervalMs: 0 });
  const c = add(b.macro, 'flow.wait', { ms: 2 }, { kind: 'slot', slot: { parentId: b.id, port: 'body' }, index: 0 });
  const d = add(c.macro, 'flow.wait', { ms: 3 });
  return { macro: d.macro, first: a.id, loop: b.id, inner: c.id, last: d.id };
}

describe('step clipboard and reordering', () => {
  it('pastes nested blocks with fresh ids into another macro', () => {
    const s = sample();
    // `inner` is nested in `loop`, so it must not be pasted twice.
    const clip = copyBlocks(s.macro, [s.inner, s.loop]);
    expect(clip.actions).toHaveLength(2);
    const target = createEmptyMacro();
    const res = pasteBlocks(target, clip, { kind: 'slot', slot: { parentId: null, port: '' }, index: 99 });
    expect(res.macro.actions).toHaveLength(2);
    expect(res.allIds.some((id) => id === s.loop || id === s.inner)).toBe(false);
    const forest = parseFlow(res.macro);
    expect(forest.entry.map((n) => n.id)).toEqual(res.newIds);
    expect(forest.entry[0].children.body).toHaveLength(1);
  });

  it('moves a step within its chain and stops at the ends', () => {
    const s = sample();
    expect(parseFlow(shiftNode(s.macro, s.last, -1)).entry.map((n) => n.id)).toEqual([s.first, s.last, s.loop]);
    expect(shiftNode(s.macro, s.first, -1)).toBe(s.macro);
    expect(shiftNode(s.macro, s.inner, 1)).toBe(s.macro);
  });
});

describe('run log text', () => {
  it('writes a header and one line per entry', () => {
    const time = new Date(2026, 0, 31, 14, 5, 9, 7).getTime();
    const text = formatRunLog([{ kind: 'action', message: 'Wait 1ms', time, elapsedMs: 1234, step: 'Wait' }], { macroName: 'Demo', mode: 'dry', startedAt: time, status: 'success', dropped: 5 });
    expect(text).toContain('Macro:   Demo');
    expect(text).toContain('Mode:    Dry run');
    expect(text).toContain('oldest 5 entries');
    expect(text).toMatch(/14:05:09\.007 +\+1\.234s {2}ACTION {3}Wait 1ms \[Wait\]\n$/);
    expect(runLogFileName('Demo', time)).toBe('Demo log 2026-01-31 14-05-09');
  });
});
