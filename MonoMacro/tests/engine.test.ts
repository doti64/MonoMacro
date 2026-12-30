import { describe, expect, it } from 'vitest';
import { runMacro } from '@core/engine/engine';
import { createEmptyMacro } from '@core/factory';
import { getDef } from '@core/flow';
import { appendToEntry, createAction, insertNewAction, type InsertTarget } from '@core/ops';
import type { Macro, Params } from '@core/types';
import { hexToRgb, VirtualHost } from './helpers';

interface Built {
  macro: Macro;
  id: string;
}

function add(macro: Macro, type: string, params: Params = {}, target?: InsertTarget): Built {
  const action = createAction(type, { params: { ...getDef(type).defaults(), ...params } });
  const res = target ? insertNewAction(macro, target, action) : appendToEntry(macro, action);
  return { macro: res.macro, id: res.id };
}

function body(loopId: string, index = 0): InsertTarget {
  return { kind: 'slot', slot: { parentId: loopId, port: 'body' }, index };
}
function branch(ifId: string, port: 'true' | 'false', index = 0): InsertTarget {
  return { kind: 'slot', slot: { parentId: ifId, port }, index };
}

const always = (value: boolean) => (value ? { type: 'chance', chance: 100 } : { type: 'chance', chance: 0 });

describe('engine: linear actions', () => {
  it('executes click, wait and combo key press in order with accurate timing', async () => {
    const host = new VirtualHost();
    let { macro } = add(createEmptyMacro(), 'mouse.click', { button: 'left', count: 2, holdMs: 50, intervalMs: 80, moveFirst: true, x: 100, y: 200 });
    macro = add(macro, 'flow.wait', { ms: 500, jitterMs: 0 }).macro;
    macro = add(macro, 'key.press', { key: 'Ctrl+C', holdMs: 40 }).macro;

    const res = await runMacro(macro, host);
    expect(res.status).toBe('success');
    expect(res.steps).toBe(3);
    expect(host.ops).toEqual([
      'move 100,200',
      'down left',
      'up left',
      'down left',
      'up left',
      'key +17',
      'key +67',
      'key -67',
      'key -17'
    ]);
    // 50 hold + 80 interval + 50 hold + 500 wait + 40 hold
    expect(res.durationMs).toBe(720);
    expect(host.time).toBe(1_000_000 + 720);
  });

  it('interpolates mouse movement over the requested duration', async () => {
    const host = new VirtualHost();
    host.cursor = { x: 0, y: 100 };
    const { macro } = add(createEmptyMacro(), 'mouse.move', { x: 300, y: 100, duration: 300, curve: 'linear' });
    const res = await runMacro(macro, host);
    expect(res.status).toBe('success');
    const moves = host.ops.filter((o) => o.startsWith('move '));
    expect(moves.length).toBe(20);
    expect(moves[moves.length - 1]).toBe('move 300,100');
    expect(res.durationMs).toBe(300);
  });

  it('supports drag, wheel, key down/up, typing and system actions', async () => {
    const host = new VirtualHost();
    let { macro } = add(createEmptyMacro(), 'mouse.drag', { x1: 10, y1: 20, x2: 110, y2: 20, button: 'left', duration: 150 });
    macro = add(macro, 'mouse.scroll', { direction: 'up', amount: 2, intervalMs: 10 }).macro;
    macro = add(macro, 'key.down', { key: 'Shift' }).macro;
    macro = add(macro, 'key.press', { key: 'A', holdMs: 0 }).macro;
    macro = add(macro, 'key.up', { key: 'Shift' }).macro;
    macro = add(macro, 'key.type', { text: 'hi!', intervalMs: 20 }).macro;
    macro = add(macro, 'system.clipboard', { text: 'clip' }).macro;
    macro = add(macro, 'system.open', { target: 'https://example.com' }).macro;

    const res = await runMacro(macro, host);
    expect(res.status).toBe('success');
    expect(host.ops[0]).toBe('move 10,20');
    expect(host.ops[1]).toBe('down left');
    const upIdx = host.ops.indexOf('up left');
    expect(upIdx).toBeGreaterThan(1);
    expect(host.ops).toContain('move 110,20');
    expect(host.ops.filter((o) => o === 'wheel 120')).toHaveLength(2);
    expect(host.ops).toContain('key +16'); // Shift down (VK 0x10)
    expect(host.ops).toContain('key +65'); // A
    expect(host.ops).toContain('key -65');
    expect(host.ops).toContain('key -16');
    expect(host.ops).toContain('type hi!');
    expect(host.ops).toContain('clipboard clip');
    expect(host.ops).toContain('open https://example.com');
    expect(res.durationMs).toBe(150 + 10 + 60);
  });
});

describe('engine: control flow', () => {
  it('runs a counted loop and respects disabled steps', async () => {
    const host = new VirtualHost();
    let built = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 3, intervalMs: 25 });
    const loopId = built.id;
    built = add(built.macro, 'key.press', { key: 'E', holdMs: 10 }, body(loopId));
    const pressId = built.id;
    built = add(built.macro, 'flow.wait', { ms: 100 }, body(loopId, 1));
    let macro = built.macro;
    // Disable the wait: it should be skipped without consuming time.
    macro = { ...macro, actions: macro.actions.map((a) => (a.type === 'flow.wait' ? { ...a, enabled: false } : a)) };
    macro = add(macro, 'flow.log', { message: 'done', level: 'success' }, { kind: 'after', nodeId: loopId }).macro;

    const res = await runMacro(macro, host);
    expect(res.status).toBe('success');
    expect(host.ops.filter((o) => o === 'key +69')).toHaveLength(3); // E
    // 3 * 10ms hold + 2 * 25ms interval
    expect(res.durationMs).toBe(80);
    expect(host.logs().some((l) => l.message === 'done' && l.level === 'success')).toBe(true);
    // Disabled step has no node events.
    expect(host.events.some((e) => e.type === 'node' && e.nodeId === pressId)).toBe(true);
  });

  it('handles nested loops, break and continue', async () => {
    const host = new VirtualHost();
    // Outer loop 3x: log "outer"; inner loop 5x: click; if chance 100% -> break inner.
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 3, intervalMs: 0 });
    const outer = b.id;
    b = add(b.macro, 'key.press', { key: 'A', holdMs: 0 }, body(outer));
    b = add(b.macro, 'flow.loop', { mode: 'count', count: 5, intervalMs: 0 }, body(outer, 1));
    const inner = b.id;
    // body of inner: click; if (chance 100%) { break }
    let tmp = add(b.macro, 'mouse.click', { moveFirst: false, holdMs: 0, count: 1 }, body(inner));
    const ifB = add(tmp.macro, 'flow.if', { condition: always(true) }, body(inner, 1));
    tmp = add(ifB.macro, 'flow.break', {}, branch(ifB.id, 'true'));
    const macro = tmp.macro;

    const res = await runMacro(macro, host);
    expect(res.status).toBe('success');
    expect(host.ops.filter((o) => o === 'key +65')).toHaveLength(3); // A pressed 3 times
    expect(host.ops.filter((o) => o === 'down left')).toHaveLength(3); // click once per outer iteration
    expect(host.ops.filter((o) => o === 'key -65')).toHaveLength(3);
  });

  it('supports continue (skips the rest of the iteration)', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 3 });
    const loop = b.id;
    let tmp = add(b.macro, 'key.press', { key: 'A', holdMs: 0 }, body(loop, 0));
    tmp = add(tmp.macro, 'flow.continue', {}, body(loop, 1));
    tmp = add(tmp.macro, 'key.press', { key: 'B', holdMs: 0 }, body(loop, 2));
    const res = await runMacro(tmp.macro, host);
    expect(res.status).toBe('success');
    expect(host.ops.filter((o) => o === 'key +65')).toHaveLength(3);
    expect(host.ops.filter((o) => o === 'key +66')).toHaveLength(0);
  });

  it('evaluates a while loop against screen pixels each iteration', async () => {
    let green = true;
    let clicks = 0;
    const host = new VirtualHost({
      pixel: (x, y) => {
        expect(x).toBe(10);
        expect(y).toBe(20);
        return green ? hexToRgb('#00ff00') : hexToRgb('#ff0000');
      }
    });
    host.input.mouseButton = async (btn, down) => {
      host.ops.push(`${down ? 'down' : 'up'} ${btn}`);
      if (!down) {
        clicks += 1;
        if (clicks === 3) green = false;
      }
    };
    let b = add(createEmptyMacro(), 'flow.loop', {
      mode: 'while',
      condition: { type: 'pixel', x: 10, y: 20, color: '#00ff00', tolerance: 5 },
      maxIterations: 100,
      intervalMs: 0
    });
    const loop = b.id;
    b = add(b.macro, 'mouse.click', { holdMs: 0 }, body(loop));
    b = add(b.macro, 'flow.wait', { ms: 100 }, body(loop, 1));
    b = add(b.macro, 'flow.log', { message: 'healed' }, { kind: 'after', nodeId: loop });

    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('success');
    expect(clicks).toBe(3);
    expect(host.ops.filter((o) => o.startsWith('pixel '))).toHaveLength(4);
    expect(res.durationMs).toBe(300);
    expect(host.logs().some((l) => l.message === 'healed')).toBe(true);
  });

  it('evaluates if/else branches and continues to the next step', async () => {
    const host = new VirtualHost({ pixel: () => hexToRgb('#ffffff') });
    let b = add(createEmptyMacro(), 'flow.if', { condition: { type: 'pixel', x: 1, y: 2, color: '#ffffff', tolerance: 2 } });
    const cond = b.id;
    b = add(b.macro, 'flow.log', { message: 'then' }, branch(cond, 'true'));
    b = add(b.macro, 'flow.log', { message: 'else' }, branch(cond, 'false'));
    b = add(b.macro, 'flow.log', { message: 'after' }, { kind: 'after', nodeId: cond });

    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('success');
    const msgs = host.logs().map((l) => l.message);
    expect(msgs).toContain('then');
    expect(msgs).not.toContain('else');
    expect(msgs[msgs.length - 1]).toBe('after');

    const host2 = new VirtualHost({ pixel: () => hexToRgb('#000000') });
    const res2 = await runMacro(b.macro, host2);
    expect(res2.status).toBe('success');
    const msgs2 = host2.logs().map((l) => l.message);
    expect(msgs2).toContain('else');
    expect(msgs2).not.toContain('then');
  });

  it('repeats the whole macro and applies repeat delay', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'key.press', { key: 'Q', holdMs: 10 });
    b.macro = { ...b.macro, settings: { repeat: 3, repeatDelayMs: 100 } };
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('success');
    expect(res.repeats).toBe(3);
    expect(host.ops.filter((o) => o === 'key +81')).toHaveLength(3);
    expect(res.durationMs).toBe(3 * 10 + 2 * 100);
  });

  it('skips the body of a disabled control block', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 5, condition: always(true) });
    const loop = b.id;
    b = add(b.macro, 'mouse.click', {}, body(loop));
    b.macro = { ...b.macro, actions: b.macro.actions.map((a) => (a.id === loop ? { ...a, enabled: false } : a)) };
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('success');
    expect(host.ops).toEqual([]);
  });

  it('end macro stops all loops successfully', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 100, intervalMs: 10 });
    const loop = b.id;
    let tmp = add(b.macro, 'key.press', { key: 'A', holdMs: 0 }, body(loop, 0));
    tmp = add(tmp.macro, 'flow.stop', {}, body(loop, 1));
    tmp = add(tmp.macro, 'key.press', { key: 'B', holdMs: 0 }, body(loop, 2));
    const res = await runMacro(tmp.macro, host);
    expect(res.status).toBe('success');
    expect(host.ops.filter((o) => o === 'key +65')).toHaveLength(1);
    expect(host.ops.filter((o) => o === 'key +66')).toHaveLength(0);
    expect(res.durationMs).toBe(0);
  });
});

describe('engine: failures and cancellation', () => {
  it('reports invalid key names with the failing node id', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'flow.wait', { ms: 10 });
    b = add(b.macro, 'key.press', { key: 'Bogus+Key', holdMs: 10 });
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('error');
    expect(res.failedNodeId).toBe(b.id);
    expect(res.error).toContain('Invalid key');
  });

  it('reports unknown action types', async () => {
    const host = new VirtualHost();
    const b = add(createEmptyMacro(), 'plugin.missing');
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('error');
    expect(res.error).toMatch(/not installed/i);
    expect(res.failedNodeId).toBe(b.id);
  });

  it('stops when aborted by the user', async () => {
    const controller = new AbortController();
    let tick = 0;
    const host = new VirtualHost({
      signal: controller.signal,
      onOp: (_h, op) => {
        if (op === 'down left') {
          tick += 1;
          if (tick === 2) controller.abort();
        }
      }
    });
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'count', count: 50 });
    const loop = b.id;
    b = add(b.macro, 'mouse.click', { holdMs: 0 }, body(loop));
    b = add(b.macro, 'flow.wait', { ms: 500 }, body(loop, 1));
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('stopped');
    expect(res.steps).toBeLessThan(20);
  });

  it('enforces the step limit for endless loops', async () => {
    const host = new VirtualHost();
    let b = add(createEmptyMacro(), 'flow.loop', { mode: 'infinite' });
    const loop = b.id;
    b = add(b.macro, 'flow.wait', { ms: 0 }, body(loop));
    const res = await runMacro(b.macro, host, { maxSteps: 25 });
    expect(res.status).toBe('error');
    expect(res.error).toMatch(/Step limit/);
  });

  it('fails when pixel reads are unavailable', async () => {
    const host = new VirtualHost();
    host.screen.getPixel = async () => {
      throw new Error('backend offline');
    };
    const b = add(createEmptyMacro(), 'flow.if', { condition: { type: 'pixel', x: 0, y: 0, color: '#ffffff', tolerance: 0 } });
    const res = await runMacro(b.macro, host);
    expect(res.status).toBe('error');
    expect(res.error).toContain('Could not read pixel (0, 0): backend offline');
  });
});
