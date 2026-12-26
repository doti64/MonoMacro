import { describe, expect, it } from 'vitest';
import { MacroDebugger, type PauseInfo, type ResumeCommand } from '@core/engine/debugger';
import { runMacro } from '@core/engine/engine';
import { createEmptyMacro } from '@core/factory';
import { getDef, parseFlow } from '@core/flow';
import { appendToEntry, copyBlocks, createAction, insertNewAction, pasteBlocks, shiftNode, type InsertTarget } from '@core/ops';
import { formatRunLog, runLogFileName } from '@core/runLog';
import type { Macro, Params } from '@core/types';
import { VirtualHost } from './helpers';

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

/** Runs a macro and answers each pause with the next command (default: continue). */
async function drive(macro: Macro, opts: { breakpoints?: string[]; pauseAtStart?: boolean }, commands: ResumeCommand[] = []) {
  const pauses: PauseInfo[] = [];
  const debug: MacroDebugger = new MacroDebugger({
    ...opts,
    onPause: (info) => {
      pauses.push(info);
      const next = commands.shift() ?? { type: 'continue' };
      queueMicrotask(() => debug.resume(next));
    }
  });
  const result = await runMacro(macro, new VirtualHost(), { debug });
  return { result, pauses };
}

const step: ResumeCommand = { type: 'step' };
const over: ResumeCommand = { type: 'step-over' };

describe('debugger', () => {
  it('pauses at a breakpoint on every loop iteration and reports the loop state', async () => {
    const s = sample();
    const { result, pauses } = await drive(s.macro, { breakpoints: [s.inner] });
    expect(result.status).toBe('success');
    expect(pauses.map((p) => [p.nodeId, p.reason, p.depth, p.loops])).toEqual([
      [s.inner, 'breakpoint', 1, [{ nodeId: s.loop, iteration: 1, total: 2 }]],
      [s.inner, 'breakpoint', 1, [{ nodeId: s.loop, iteration: 2, total: 2 }]]
    ]);
  });

  it('steps through every instruction', async () => {
    const s = sample();
    const { result, pauses } = await drive(s.macro, { pauseAtStart: true }, [step, step, step, step, step]);
    expect(pauses.map((p) => p.nodeId)).toEqual([s.first, s.loop, s.inner, s.inner, s.last]);
    expect(pauses.map((p) => p.step)).toEqual([1, 2, 3, 4, 5]);
    expect(pauses[0].reason).toBe('start');
    expect(result.steps).toBe(5);
  });

  it('steps over nested steps but still honours breakpoints inside', async () => {
    const s = sample();
    const plain = await drive(s.macro, { pauseAtStart: true }, [over, over, over]);
    expect(plain.pauses.map((p) => p.nodeId)).toEqual([s.first, s.loop, s.last]);
    const withBp = await drive(s.macro, { pauseAtStart: true, breakpoints: [s.inner] }, [over, over]);
    expect(withBp.pauses.map((p) => p.nodeId)).toEqual([s.first, s.loop, s.inner, s.inner]);
  });

  it('runs to a chosen step', async () => {
    const s = sample();
    const { pauses } = await drive(s.macro, { pauseAtStart: true }, [{ type: 'run-to', nodeId: s.last }]);
    expect(pauses.map((p) => [p.nodeId, p.reason])).toEqual([
      [s.first, 'start'],
      [s.last, 'run-to']
    ]);
  });

  it('skips breakpoints on disabled steps', async () => {
    const s = sample();
    const macro = { ...s.macro, actions: s.macro.actions.map((a) => (a.id === s.last ? { ...a, enabled: false } : a)) };
    expect((await drive(macro, { breakpoints: [s.last] })).pauses).toHaveLength(0);
  });

  it('stops while paused without running the step', async () => {
    const s = sample();
    const controller = new AbortController();
    const debug = new MacroDebugger({ pauseAtStart: true, onPause: () => queueMicrotask(() => controller.abort()) });
    const result = await runMacro(s.macro, new VirtualHost({ signal: controller.signal }), { debug });
    expect(result.status).toBe('stopped');
    expect(result.steps).toBe(0);
    expect(debug.paused).toBeNull();
  });

  it('tracks paused time and applies pause requests and breakpoint edits mid-run', async () => {
    const s = sample();
    let clock = 0;
    const seen: string[] = [];
    const debug: MacroDebugger = new MacroDebugger({
      pauseAtStart: true,
      now: () => clock,
      onPause: (info) => {
        seen.push(`${info.nodeId}:${info.reason}`);
        clock += 500;
        if (seen.length === 1) debug.setBreakpoints([s.last]);
        queueMicrotask(() => {
          debug.resume({ type: 'continue' });
          if (seen.length === 1) debug.requestPause();
        });
      }
    });
    await runMacro(s.macro, new VirtualHost(), { debug });
    // requestPause is ignored while still paused, so only the new breakpoint hits.
    expect(seen[0]).toBe(`${s.first}:start`);
    expect(seen[seen.length - 1]).toBe(`${s.last}:breakpoint`);
    expect(debug.pausedMs).toBe(seen.length * 500);
    expect(debug.resume({ type: 'continue' })).toBe(false);
  });
});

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
