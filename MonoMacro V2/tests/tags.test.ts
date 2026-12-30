import { expect, it } from 'vitest';
import { expressionError } from '@core/expressions';
import { TAGS, applySuggestion, brokenTag, completeTag, previewText, renameInText, textExpression } from '@core/tags';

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

/** `|` is the cursor. */
const complete = (marked: string) => {
  const cursor = marked.indexOf('|');
  const text = marked.replace('|', '');
  return { text, found: completeTag(text, cursor, [{ name: 'count', kind: 'variable', about: 'local number' }], known) };
};
const names = (marked: string) => complete(marked).found?.suggestions.map((s) => s.name) ?? [];
const accept = (marked: string, name: string) => {
  const { text, found } = complete(marked);
  const next = applySuggestion(text, found!, found!.suggestions.find((s) => s.name === name)!);
  return `${next.text.slice(0, next.cursor)}|${next.text.slice(next.cursor)}`;
};

it('suggests names in tags', () => {
  // What begins like the typed text comes first
  expect(names('at ${ti|')).toEqual(['Time', 'Time24', 'Timestamp', 'FileTime', 'StartTime', 'format_time']);
  expect(names('${co|').slice(0, 2)).toEqual(['count', 'contains']);
  expect(names('${|')[0]).toBe('count');
  expect(names('${count + el|')).toEqual(['Elapsed', 'ElapsedSeconds']);
  // A variable of the same name hides the tag
  expect(names('${Date|')).not.toContain('Date');
  for (const quiet of ['ti|', '$|', '|${Time}', '${Time}|', '${"ti|', '${2ti|', '${count ti|', '${count |', '${HOME|', '${a\nti|', '${Time24|}']) expect([quiet, names(quiet)]).toEqual([quiet, []]);
});

it('fills in suggestions', () => {
  expect(accept('at ${ti|', 'Time')).toBe('at ${Time}|');
  expect(accept('${ti| and ${Date}', 'Time')).toBe('${Time}| and ${Date}');
  expect(accept('${ti|} left', 'Time')).toBe('${Time}| left');
  expect(accept('${Ti|me}', 'Time24')).toBe('${Time24}|');
  expect(accept('${ti| + 1}', 'Timestamp')).toBe('${Timestamp| + 1}');
  expect(accept('${up|', 'upper')).toBe('${upper(|)}');
  expect(accept('${up|(count)}', 'upper')).toBe('${upper(|count)}');
  expect(accept('${upper(we|)}', 'Weekday')).toBe('${upper(Weekday|)}');
  expect(accept('${upper(we|', 'Weekday')).toBe('${upper(Weekday|');
  expect(accept('${tasks|', 'tasks_running')).toBe('${tasks_running()}|');
  expect(accept('${tasks|}', 'tasks_running')).toBe('${tasks_running()}|');
});
