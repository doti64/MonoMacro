/** Memory steps in the editor. Reading is tested in crates/memory/tests/memory.rs. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { memoryActions } from '@core/actions';
import type { Macro, Params } from '@core/types';
import { validateMacro } from '@core/validate';
import { DEFAULT_SETTINGS, fileName } from '@shared/api';

it('is off and approves nothing by default', () => {
  expect([DEFAULT_SETTINGS.allowMemory, DEFAULT_SETTINGS.memoryApps]).toEqual([false, []]);
  expect(fileName('C:\\Games\\game.exe')).toBe('game.exe');
});

it('only offers fields that fit the data type', () => {
  const read = memoryActions.find((a) => a.type === 'memory.read')!;
  const shown = (params: Params) => read.params.filter((f) => !f.showIf || f.showIf({ ...read.defaults(), ...params })).map((f) => f.key);
  expect(shown({ dataType: 'int32' })).toContain('difference');
  expect(shown({ dataType: 'int32' })).not.toContain('length');
  expect(shown({ dataType: 'text' })).toContain('length');
  expect(shown({ dataType: 'text' })).not.toContain('difference');
  const value = read.params.find((f) => f.key === 'value')!;
  const type = (dataType: string) => value.type === 'output' && value.valueTypeOf?.({ dataType });
  expect(['uint64', 'double', 'boolean', 'pointer', 'text16'].map(type)).toEqual(['number', 'number', 'boolean', 'text', 'text']);
});

it('has a working example', () => {
  const { macro } = JSON.parse(readFileSync('examples/read-memory.mmacro', 'utf8')) as { macro: Macro };
  expect(validateMacro(macro)).toEqual([]);
});
