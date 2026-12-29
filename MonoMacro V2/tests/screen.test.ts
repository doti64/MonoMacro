import { expect, it } from 'vitest';
import { boxOrigin } from '@core/actions/screen';
import type { ActionInstance, Params } from '@core/types';

const step = (type: string, params: Params, bindings?: Record<string, string>) => ({ id: type, type, params, bindings }) as unknown as ActionInstance;

it('knows where a box on the screen belongs', () => {
  const region = { area: 'region', monitor: 2, x: -5, y: 6, width: 70, height: 80, result: 'shot' };
  const capture = step('screen.capture', region);
  expect(boxOrigin(capture, [])).toBeNull();
  expect(boxOrigin(step('screen.capture', { area: 'full' }), [])).toBeUndefined();
  expect(boxOrigin(step('image.resize', region), [])).toBeUndefined();

  for (const type of ['vision.add', 'vision.detect']) {
    const use = step(type, { area: 'region', image: ['shot'] });
    const origin = (...steps: ActionInstance[]) => boxOrigin(use, [...steps, use]);
    expect(origin(capture)).toEqual({ area: 'region', x: -5, y: 6, width: 70, height: 80 });
    expect(origin(step('screen.capture', { ...region, area: 'monitor' }))).toEqual({ area: 'monitor', monitor: 2 });
    expect(origin(step('screen.capture', { ...region, area: 'full' }))).toEqual({ area: 'full' });
    // Unknown or ambiguous
    expect(origin()).toBeUndefined();
    expect(origin(capture, capture)).toBeUndefined();
    expect(origin(capture, step('image.resize', { image: ['shot'], result: 'shot' }))).toBeUndefined();
    expect(origin(step('image.open', { result: 'shot' }))).toBeUndefined();
    expect(origin(step('screen.capture', region, { x: 'left' }))).toBeUndefined();
    expect(origin(step('screen.capture', { ...region, result: 'other' }))).toBeUndefined();
  }
});
