/** Color steps in the editor. Searching is tested in crates/modules/src/color.rs. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { boxOrigin, isPoint } from '@core/actions/screen';
import { createAction } from '@core/ops';
import type { Macro, Params } from '@core/types';
import { validateMacro } from '@core/validate';

const step = (type: string, params: Params) => {
  const base = createAction(type);
  return { ...base, params: { ...base.params, ...params } };
};

it('offers the right way to select on the screen', () => {
  for (const type of ['color.find', 'color.wait', 'color.measure']) {
    // Boxes count from the corner of the screen, like mouse steps.
    expect(boxOrigin(step(type, { area: 'region' }), [])).toBeNull();
    expect(boxOrigin(step(type, { area: 'full' }), [])).toBeUndefined();
    expect(isPoint(type)).toBe(false);
  }
  expect(['mouse.move', 'mouse.click', 'color.get', 'mouse.scroll', 'screen.capture'].map(isPoint)).toEqual([true, true, true, false, false]);
});

it('has a working example', () => {
  const { macro } = JSON.parse(readFileSync('examples/click-color.mmacro', 'utf8')) as { macro: Macro };
  expect(validateMacro(macro)).toEqual([]);
});
