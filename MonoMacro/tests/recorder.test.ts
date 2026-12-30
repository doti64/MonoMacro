import { describe, expect, it } from 'vitest';
import { RecorderConverter, type RawInputEvent } from '@core/recorder';

const key = (vk: number, down: boolean, time: number, extended = false): RawInputEvent => ({ type: 'key', vk, down, extended, time });
const move = (x: number, y: number, time: number): RawInputEvent => ({ type: 'move', x, y, time });
const btn = (button: 'left' | 'right' | 'middle', down: boolean, x: number, y: number, time: number): RawInputEvent => ({ type: 'button', button, down, x, y, time });
const wheel = (delta: number, time: number): RawInputEvent => ({ type: 'wheel', delta, x: 0, y: 0, time });

function feedAll(conv: RecorderConverter, events: RawInputEvent[]) {
  const out = events.flatMap((e) => conv.feed(e));
  return out;
}

describe('RecorderConverter', () => {
  it('turns a mouse movement and click into a move step followed by a click step', () => {
    const conv = new RecorderConverter();
    const steps = feedAll(conv, [move(10, 10, 0), move(100, 100, 50), move(200, 150, 100), btn('left', true, 200, 150, 300), btn('left', false, 200, 150, 380)]);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toEqual({ time: 100, step: { type: 'mouse.move', params: { x: 200, y: 150, duration: 100, curve: 'smooth' } } });
    const flushed = conv.tick(900);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].step.type).toBe('mouse.click');
    expect(flushed[0].step.params).toMatchObject({ button: 'left', count: 1, holdMs: 80, moveFirst: false, x: 200, y: 150 });
  });

  it('merges two quick clicks into a double click', () => {
    const conv = new RecorderConverter();
    const steps = [...feedAll(conv, [btn('left', true, 50, 50, 0), btn('left', false, 50, 50, 60), btn('left', true, 51, 50, 150), btn('left', false, 51, 50, 210)]), ...conv.tick(1000)];
    expect(steps).toHaveLength(1);
    expect(steps[0].step.params).toMatchObject({ button: 'left', count: 2, intervalMs: 90 });
    expect(Number(steps[0].step.params.holdMs)).toBe(60);
  });

  it('emits separate clicks when the second click is far away or late', () => {
    const conv = new RecorderConverter();
    const steps = [...feedAll(conv, [btn('left', true, 50, 50, 0), btn('left', false, 50, 50, 50), btn('left', true, 300, 300, 200), btn('left', false, 300, 300, 250)]), ...conv.tick(2000)];
    expect(steps.map((s) => s.step.params.count)).toEqual([1, 1]);
  });

  it('converts a held drag into down, move and up actions', () => {
    const conv = new RecorderConverter();
    const steps = feedAll(conv, [
      move(50, 50, 0),
      btn('left', true, 50, 50, 200),
      move(30, 30, 230),
      move(80, 70, 280),
      btn('left', false, 80, 70, 300)
    ]);
    expect(steps.map((s) => s.step.type)).toEqual(['mouse.move', 'mouse.down', 'mouse.move', 'mouse.up']);
    expect(steps[0].step.params).toMatchObject({ x: 50, y: 50, duration: 0 });
    expect(steps[2].step.params).toMatchObject({ x: 80, y: 70, duration: 100, curve: 'smooth' });
    expect(conv.tick(5000)).toEqual([]);
  });

  it('records combos with modifiers and standalone modifier presses', () => {
    const conv = new RecorderConverter();
    const steps = feedAll(conv, [key(0x11, true, 0), key(0x43, true, 20), key(0x43, false, 140), key(0x11, false, 150)]);
    expect(steps).toHaveLength(1);
    expect(steps[0].step).toEqual({ type: 'key.press', params: { key: 'Ctrl+C', holdMs: 120 } });

    const conv2 = new RecorderConverter();
    const steps2 = feedAll(conv2, [key(0xa0, true, 0), key(0x41, true, 10), key(0x41, false, 70), key(0xa0, false, 80)]);
    expect(steps2).toHaveLength(1);
    expect(steps2[0].step.params).toEqual({ key: 'Shift+A', holdMs: 60 });

    const conv3 = new RecorderConverter();
    const steps3 = feedAll(conv3, [key(0x10, true, 0), key(0x10, false, 80)]);
    expect(steps3[0].step.params).toEqual({ key: 'Shift', holdMs: 80 });
  });

  it('ignores reserved hotkeys and key auto-repeat', () => {
    const conv = new RecorderConverter({ ignoreKeys: [0x77, 0x78] });
    const steps = feedAll(conv, [key(0x77, true, 0), key(0x77, false, 60), key(0x41, true, 100), key(0x41, true, 130), key(0x41, true, 160), key(0x41, false, 200)]);
    expect(steps).toHaveLength(1);
    expect(steps[0].step.params).toEqual({ key: 'A', holdMs: 100 });
  });

  it('merges wheel bursts into a single scroll action', () => {
    const conv = new RecorderConverter();
    feedAll(conv, [wheel(-120, 0), wheel(-120, 50), wheel(-240, 90)]);
    const steps = conv.tick(1000);
    expect(steps).toHaveLength(1);
    expect(steps[0].step).toEqual({ type: 'mouse.scroll', params: { direction: 'down', amount: 4, intervalMs: 30 } });
  });

  it('drops buffered gestures newer than the cutoff when stopped from the UI', () => {
    const conv = new RecorderConverter();
    feedAll(conv, [move(10, 10, 0), move(20, 20, 30), btn('left', true, 20, 20, 600), btn('left', false, 20, 20, 650)]);
    const steps = conv.flush(700, 500);
    expect(steps).toEqual([]);
  });

  it('flushes everything on stop', () => {
    const conv = new RecorderConverter();
    const steps = [
      ...feedAll(conv, [move(10, 10, 0), move(20, 20, 30), btn('left', true, 20, 20, 60), btn('left', false, 20, 20, 100), key(0x20, true, 120), key(0x20, false, 160)]),
      ...conv.flush(200)
    ];
    // The move is emitted before the click, and the buffered click is emitted before the later key press.
    expect(steps.map((s) => s.step.type)).toEqual(['mouse.move', 'mouse.click', 'key.press']);
    expect(steps[1].step.params).toMatchObject({ count: 1, holdMs: 40 });
  });
});
