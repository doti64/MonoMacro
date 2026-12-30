import { expect, it } from 'vitest';
import { expressionError } from '@core/expressions';
import { TAGS, brokenTag, previewText, renameInText, textExpression } from '@core/tags';

const known = new Set(['count', 'Date']);
const now = new Date(2026, 11, 9, 15, 46, 3);

it('describes texts with tags', () => {
  expect(previewText('Started macro at ${Time}', known, 'Farm', now)).toBe('Started macro at 3:46 PM');
  expect(previewText('${macro} ${count} ${Date} ${FileTime} ${LongDate} ${nope}', known, 'Farm', now)).toBe('Farm ‹count› ‹Date› 2026-12-09_15-46-03 December 9, 2026 ${nope}');
  // The names are listed twice because of the order in which the files load.
  for (const { name } of TAGS) expect(expressionError(name, new Set())).toBeNull();

  expect(brokenTag('${Time} ${count}', known)).toBeNull();
  expect(brokenTag('a ${Tmie}', known)).toEqual({ tag: '${Tmie}', problem: 'There is no tag or variable "Tmie".' });
  expect(brokenTag('a ${Time', known)?.problem).toContain('closing }');
});

it('renames variables in tags', () => {
  expect(renameInText('count ${count} ${count+1} ${x} ${"count"} ${count', 'count', 'n')).toBe('count ${n} ${n+1} ${x} ${"count"} ${count');
});

it('turns a text with tags into an expression', () => {
  expect(textExpression('a "b"', known)).toBe('"a \\"b\\""');
  expect(textExpression('At ${Time}: ${count + 1}', known)).toBe('"At " + Time + ": " + (count + 1)');
  expect(textExpression('${count}${count}', known)).toBe('"" + count + count');
});
