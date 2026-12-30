/**
 * Small, safe expression language for variables: numbers, "text", true/false,
 * + - * / %, comparisons, and / or / not, parentheses and a few functions.
 * The editor only checks them. The engine calculates them, see crates/core/src/expr.rs.
 */
import type { Value } from './types';

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

type Expr =
  | { t: 'value'; v: Value }
  | { t: 'var'; name: string }
  | { t: 'unary'; op: string; a: Expr }
  | { t: 'binary'; op: string; a: Expr; b: Expr }
  | { t: 'call'; name: string; args: Expr[] };

interface Token {
  kind: 'num' | 'str' | 'id' | 'op' | 'end';
  text: string;
  value?: Value;
  pos: number;
}

export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORDS = new Set(['true', 'false', 'and', 'or', 'not']);
export const MAX_LENGTH = 1000;
const MAX_DEPTH = 500;

interface Fn {
  min: number;
  max: number;
  usage: string;
}

const FUNCTIONS = new Map<string, Fn>([
  ['min', { min: 1, max: 20, usage: 'min(a, b)' }],
  ['max', { min: 1, max: 20, usage: 'max(a, b)' }],
  ['round', { min: 1, max: 1, usage: 'round(x)' }],
  ['floor', { min: 1, max: 1, usage: 'floor(x)' }],
  ['ceil', { min: 1, max: 1, usage: 'ceil(x)' }],
  ['abs', { min: 1, max: 1, usage: 'abs(x)' }],
  ['random', { min: 2, max: 2, usage: 'random(from, to)' }],
  ['length', { min: 1, max: 1, usage: 'length(text)' }],
  ['contains', { min: 2, max: 2, usage: 'contains(text, part)' }],
  ['number', { min: 1, max: 1, usage: 'number(x)' }],
  ['text', { min: 1, max: 1, usage: 'text(x)' }],
  ['json', { min: 1, max: 2, usage: 'json(text, "path")' }],
  ['json_count', { min: 1, max: 2, usage: 'json_count(text, "path")' }],
  ['is_json', { min: 1, max: 1, usage: 'is_json(text)' }],
  ['color_match', { min: 2, max: 3, usage: 'color_match(color, "#ff0000", tolerance)' }],
  ['quote', { min: 1, max: 1, usage: 'quote(text)' }],
  ['encode', { min: 1, max: 1, usage: 'encode(text)' }],
  ['upper', { min: 1, max: 1, usage: 'upper(text)' }],
  ['lower', { min: 1, max: 1, usage: 'lower(text)' }],
  ['capitalize', { min: 1, max: 1, usage: 'capitalize(text)' }],
  ['trim', { min: 1, max: 1, usage: 'trim(text)' }],
  ['replace', { min: 3, max: 3, usage: 'replace(text, old, new)' }],
  ['substring', { min: 2, max: 3, usage: 'substring(text, start, length)' }],
  ['find', { min: 2, max: 2, usage: 'find(text, part)' }],
  ['count', { min: 2, max: 2, usage: 'count(text, part)' }],
  ['starts_with', { min: 2, max: 2, usage: 'starts_with(text, part)' }],
  ['ends_with', { min: 2, max: 2, usage: 'ends_with(text, part)' }],
  ['before', { min: 2, max: 2, usage: 'before(text, part)' }],
  ['after', { min: 2, max: 2, usage: 'after(text, part)' }],
  ['split', { min: 3, max: 3, usage: 'split(text, separator, index)' }],
  ['repeat', { min: 2, max: 2, usage: 'repeat(text, times)' }],
  ['pad', { min: 2, max: 3, usage: 'pad(text, length, fill)' }],
  ['fixed', { min: 2, max: 2, usage: 'fixed(x, decimals)' }],
  ['if', { min: 3, max: 3, usage: 'if(condition, then, else)' }],
  ['duration', { min: 1, max: 1, usage: 'duration(seconds)' }],
  ['format_time', { min: 1, max: 2, usage: 'format_time("yyyy-MM-dd HH:mm", timestamp)' }],
  ['task_running', { min: 1, max: 1, usage: 'task_running("name")' }],
  ['tasks_running', { min: 0, max: 0, usage: 'tasks_running()' }]
]);

/** Names of the built-in values, see tags.ts. Upper and lower case do not matter. */
const BUILT_IN = new Set(
  ['Time', 'Time24', 'Date', 'LongDate', 'Weekday', 'Year', 'Month', 'Day', 'Hour', 'Minute', 'Second', 'Timestamp', 'FileTime', 'StartTime', 'Elapsed', 'ElapsedSeconds', 'Macro', 'Script', 'Repeat'].map((n) => n.toLowerCase())
);

/** Names of the first functions. Macros may already have variables named like the newer ones, which works: only `name(` is a call. */
const RESERVED = new Set([...FUNCTIONS.keys()].slice(0, 11));

export const FUNCTION_USAGE = [...FUNCTIONS.values()].map((f) => f.usage);

/** Why a name cannot be used for a variable, or null. */
export function variableNameError(name: string): string | null {
  if (!IDENTIFIER.test(name)) return 'Use letters, digits and _ only, and do not start with a digit.';
  if (WORDS.has(name) || RESERVED.has(name)) return `"${name}" is a reserved word.`;
  if (name.length > 40) return 'Use at most 40 characters.';
  return null;
}

function tokenize(src: string): Token[] {
  if (src.length > MAX_LENGTH) throw new ExpressionError(`Expressions can have at most ${MAX_LENGTH} characters.`);
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const rest = src.slice(i);
    const num = /^(\d+(\.\d+)?|\.\d+)/.exec(rest);
    if (num) {
      tokens.push({ kind: 'num', text: num[0], value: Number(num[0]), pos: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (id) {
      tokens.push({ kind: 'id', text: id[0], pos: i });
      i += id[0].length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let text = '';
      let j = i + 1;
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\' && j + 1 < src.length) {
          j += 1;
          text += src[j] === 'n' ? '\n' : src[j] === 't' ? '\t' : src[j] === 'r' ? '\r' : src[j];
        } else text += src[j];
        j += 1;
      }
      if (j >= src.length) throw new ExpressionError('A text is missing its closing quote.');
      tokens.push({ kind: 'str', text: src.slice(i, j + 1), value: text, pos: i });
      i = j + 1;
      continue;
    }
    const op = /^(==|!=|<=|>=|&&|\|\||[-+*/%<>!(),])/.exec(rest);
    if (!op) throw new ExpressionError(ch === '=' ? 'Use == to compare values.' : `Unexpected character "${ch}".`);
    tokens.push({ kind: 'op', text: op[0], pos: i });
    i += op[0].length;
  }
  tokens.push({ kind: 'end', text: '', pos: src.length });
  return tokens;
}

const LEVELS: string[][] = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];
const ALIASES: Record<string, string> = { and: '&&', or: '||', not: '!' };

function parse(src: string): Expr {
  const tokens = tokenize(src);
  let at = 0;
  let depth = 0;
  const opOf = (tok: Token): string | null => (tok.kind === 'op' ? tok.text : tok.kind === 'id' && Object.hasOwn(ALIASES, tok.text) ? ALIASES[tok.text] : null);
  const expect = (text: string): void => {
    if (opOf(tokens[at]) !== text) throw new ExpressionError(`Expected "${text}"${tokens[at].kind === 'end' ? ' at the end' : ` before "${tokens[at].text}"`}.`);
    at += 1;
  };

  const primary = (): Expr => {
    const tok = tokens[at];
    if (tok.kind === 'num' || tok.kind === 'str') {
      at += 1;
      return { t: 'value', v: tok.value as Value };
    }
    if (tok.kind === 'id' && !opOf(tok)) {
      at += 1;
      if (tok.text === 'true' || tok.text === 'false') return { t: 'value', v: tok.text === 'true' };
      if (opOf(tokens[at]) !== '(') return { t: 'var', name: tok.text };
      at += 1;
      const args: Expr[] = [];
      if (opOf(tokens[at]) !== ')') {
        args.push(binary(0));
        while (opOf(tokens[at]) === ',') {
          at += 1;
          args.push(binary(0));
        }
      }
      expect(')');
      const fn = FUNCTIONS.get(tok.text);
      if (!fn) throw new ExpressionError(`Unknown function "${tok.text}".`);
      if (args.length < fn.min || args.length > fn.max) throw new ExpressionError(`Use ${fn.usage}.`);
      return { t: 'call', name: tok.text, args };
    }
    if (opOf(tok) === '(') {
      at += 1;
      const inner = binary(0);
      expect(')');
      return inner;
    }
    throw new ExpressionError(tok.kind === 'end' ? (at === 0 ? 'Enter a value or expression.' : 'The expression is incomplete.') : `Unexpected "${tok.text}".`);
  };

  const unary = (): Expr => {
    const op = opOf(tokens[at]);
    if (op !== '-' && op !== '!') return primary();
    at += 1;
    return nested(() => ({ t: 'unary', op, a: unary() }));
  };

  const nested = <T>(fn: () => T): T => {
    depth += 1;
    if (depth > MAX_DEPTH) throw new ExpressionError('The expression is nested too deeply.');
    const out = fn();
    depth -= 1;
    return out;
  };

  const binary = (level: number): Expr => {
    if (level === LEVELS.length) return unary();
    return nested(() => {
      let a = binary(level + 1);
      for (;;) {
        const op = opOf(tokens[at]);
        if (!op || !LEVELS[level].includes(op)) return a;
        at += 1;
        a = { t: 'binary', op, a, b: binary(level + 1) };
      }
    });
  };

  const expr = binary(0);
  if (tokens[at].kind !== 'end') throw new ExpressionError(`Unexpected "${tokens[at].text}".`);
  return expr;
}

const cache = new Map<string, Expr>();

/** Parses an expression. Throws ExpressionError with a readable message. */
export function parseExpression(src: string): Expr {
  let expr = cache.get(src);
  if (!expr) {
    expr = parse(src);
    if (cache.size > 500) cache.clear();
    cache.set(src, expr);
  }
  return expr;
}

function unknownVariable(name: string): string {
  return `Unknown variable "${name}". Put text in quotes: "${name}".`;
}

function variablesOf(e: Expr, out: Set<string>): Set<string> {
  if (e.t === 'var') out.add(e.name);
  else if (e.t === 'unary') variablesOf(e.a, out);
  else if (e.t === 'binary') {
    variablesOf(e.a, out);
    variablesOf(e.b, out);
  } else if (e.t === 'call') for (const a of e.args) variablesOf(a, out);
  return out;
}

/** Syntax problems and unknown variables, or null when the expression can run. */
export function expressionError(src: string, known: ReadonlySet<string>): string | null {
  try {
    for (const name of variablesOf(parseExpression(src), new Set())) if (!known.has(name) && !BUILT_IN.has(name.toLowerCase())) return unknownVariable(name);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Renames a variable inside an expression. Unparsable text is left alone. */
export function renameInExpression(src: string, from: string, to: string): string {
  let tokens: Token[];
  try {
    tokens = tokenize(src);
  } catch {
    return src;
  }
  let out = '';
  let last = 0;
  tokens.forEach((tok, i) => {
    if (tok.kind !== 'id' || tok.text !== from || tokens[i + 1]?.text === '(') return;
    out += src.slice(last, tok.pos) + to;
    last = tok.pos + tok.text.length;
  });
  return out + src.slice(last);
}

/** Expression that yields a fixed value. */
export function literalExpression(value: Value): string {
  return typeof value === 'string' ? `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"` : String(value);
}
