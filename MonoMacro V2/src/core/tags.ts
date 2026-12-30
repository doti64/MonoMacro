/**
 * Tags in texts, such as `Started at ${Time}`. A tag holds an expression.
 * Whatever is no valid tag stays as it is, because texts can contain `${…}` of
 * their own. The engine fills them in, see crates/core/src/tags.rs.
 */
import { ExpressionError, MAX_LENGTH, expressionError, literalExpression, renameInExpression } from './expressions';
import type { ActionInstance, ActionDefinition, ParamField } from './types';

export type TextPart = { text: string } | { tag: string };

/** Position of the `}` that ends a tag starting at `from`, or -1. Those in quotes do not count. */
function endOfTag(text: string, from: number): number {
  // Longer expressions are not valid anyway.
  const limit = Math.min(text.length, from + MAX_LENGTH + 1);
  for (let i = from; i < limit; i += 1) {
    const ch = text[i];
    if (ch === '}') return i;
    if (ch !== '"' && ch !== "'") continue;
    i += 1;
    while (i < limit && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
  }
  return -1;
}

function split(text: string, isTag: (source: string) => boolean): TextPart[] {
  const out: TextPart[] = [];
  let plain = 0;
  let i = text.indexOf('${');
  while (i >= 0) {
    const end = endOfTag(text, i + 2);
    const source = end < 0 ? '' : text.slice(i + 2, end);
    if (end >= 0 && isTag(source)) {
      if (i > plain) out.push({ text: text.slice(plain, i) });
      out.push({ tag: source });
      plain = end + 1;
      i = text.indexOf('${', plain);
    } else i = text.indexOf('${', i + 2);
  }
  if (plain < text.length) out.push({ text: text.slice(plain) });
  return out;
}

/** Splits a text at its tags. `known` holds the names of the variables. */
export function textParts(text: string, known: ReadonlySet<string>): TextPart[] {
  return split(text, (source) => expressionError(source, known) === null);
}

export function hasTags(text: string, known: ReadonlySet<string>): boolean {
  return text.includes('${') && textParts(text, known).some((p) => 'tag' in p);
}

/** What looks like a tag but is none, with the reason. */
export function brokenTag(text: string, known: ReadonlySet<string>): { tag: string; problem: string } | null {
  for (const part of textParts(text, known)) {
    if ('tag' in part) continue;
    for (let i = part.text.indexOf('${'); i >= 0; i = part.text.indexOf('${', i + 2)) {
      const end = endOfTag(part.text, i + 2);
      if (end < 0) return { tag: part.text.slice(i, i + 20), problem: 'The closing } is missing.' };
      const problem = expressionError(part.text.slice(i + 2, end), known);
      const unknown = /^Unknown variable ("\w+")/.exec(problem ?? '');
      if (unknown) return { tag: part.text.slice(i, end + 1), problem: `There is no tag or variable ${unknown[1]}.` };
      if (problem) return { tag: part.text.slice(i, end + 1), problem };
    }
  }
  return null;
}

/** Whether a field can contain tags. */
export function takesTags(type: string, field: ParamField): boolean {
  return (field.type === 'text' || field.type === 'textarea') && type !== 'flow.comment';
}

/** Whether a step has texts with tags, whose values are only known when it runs. */
export function usesTags(def: ActionDefinition, action: ActionInstance, known: ReadonlySet<string>): boolean {
  return def.params.some((f) => {
    const value = action.params[f.key];
    return takesTags(def.type, f) && action.bindings?.[f.key] === undefined && typeof value === 'string' && hasTags(value, known);
  });
}

/** Renames a variable in all tags of a text. */
export function renameInText(text: string, from: string, to: string): string {
  if (!text.includes('${')) return text;
  const valid = (source: string): boolean => {
    try {
      return renameInExpression(source, from, to) !== source;
    } catch (err) {
      if (err instanceof ExpressionError) return false;
      throw err;
    }
  };
  return split(text, valid)
    .map((p) => ('tag' in p ? `\${${renameInExpression(p.tag, from, to)}}` : p.text))
    .join('');
}

/** The expression that gives the same text as one with tags. */
export function textExpression(text: string, known: ReadonlySet<string>): string {
  if (!hasTags(text, known)) return literalExpression(text);
  const parts = textParts(text, known).map((p) => ('text' in p ? literalExpression(p.text) : /^\w+$/.test(p.tag) ? p.tag : `(${p.tag})`));
  // Starts with a text, so that + never adds numbers.
  return (parts[0].startsWith('"') ? parts : ['""', ...parts]).join(' + ');
}

const two = (n: number): string => String(n).padStart(2, '0');

/** Roughly what a text will look like, for a preview. */
export function previewText(text: string, known: ReadonlySet<string>, macro: string, now = new Date()): string {
  return textParts(text, known)
    .map((p) => {
      if ('text' in p) return p.text;
      const name = p.tag.trim();
      const tag = known.has(name) ? undefined : TAGS.find((t) => t.name.toLowerCase() === name.toLowerCase());
      return tag ? tag.example(now, macro) : `‹${name}›`;
    })
    .join('');
}

export interface TagInfo {
  name: string;
  about: string;
  example: (now: Date, macro: string) => string;
}

const clock = (d: Date): string => `${d.getHours() % 12 || 12}:${two(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
const day = (d: Date): string => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** Built-in values, in the order of the menu. Variables of the same name hide them. */
export const TAGS: TagInfo[] = [
  { name: 'Time', about: 'Time of day', example: clock },
  { name: 'Time24', about: 'Time of day, 24 hours', example: (d) => `${two(d.getHours())}:${two(d.getMinutes())}` },
  { name: 'Date', about: 'Date', example: day },
  { name: 'LongDate', about: 'Date in words', example: (d) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) },
  { name: 'Weekday', about: 'Day of the week', example: (d) => d.toLocaleDateString('en-US', { weekday: 'long' }) },
  { name: 'Year', about: 'Year', example: (d) => String(d.getFullYear()) },
  { name: 'Month', about: 'Month, 1 to 12', example: (d) => String(d.getMonth() + 1) },
  { name: 'Day', about: 'Day of the month', example: (d) => String(d.getDate()) },
  { name: 'Hour', about: 'Hour, 0 to 23', example: (d) => String(d.getHours()) },
  { name: 'Minute', about: 'Minute', example: (d) => String(d.getMinutes()) },
  { name: 'Second', about: 'Second', example: (d) => String(d.getSeconds()) },
  { name: 'Timestamp', about: 'Seconds since 1970, e.g. for Discord: <t:${Timestamp}:R>', example: (d) => String(Math.floor(d.getTime() / 1000)) },
  { name: 'FileTime', about: 'Date and time for file names', example: (d) => `${day(d)}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}` },
  { name: 'StartTime', about: 'When the macro was started', example: clock },
  { name: 'Elapsed', about: 'How long the macro has been running, without pauses', example: () => '1h 5m 12s' },
  { name: 'ElapsedSeconds', about: 'The same in seconds', example: () => '3912' },
  { name: 'Macro', about: 'Name of the macro', example: (_, macro) => macro },
  { name: 'Script', about: 'Name of the script this step is in', example: () => 'Main' },
  { name: 'Repeat', about: 'Which repeat of the macro this is, starting with 1', example: () => '1' }
];
