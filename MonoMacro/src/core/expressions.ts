/**
 * Small, safe expression language for variables: numbers, "text", true/false,
 * + - * / %, comparisons, and / or / not, parentheses and a few functions.
 * Expressions are parsed into a tree and interpreted; no code is generated.
 */
import type { Value } from './types';

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

export interface ExpressionEnv {
  get(name: string): Value | undefined;
  rng(): number;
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
const MAX_LENGTH = 1000;
const MAX_DEPTH = 500;
const MAX_TEXT = 100_000;

export function toNumeric(v: Value): number {
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = typeof v === 'number' ? v : v.trim() === '' ? NaN : Number(v);
  if (!Number.isFinite(n)) throw new ExpressionError(`${JSON.stringify(v)} is not a number.`);
  return n;
}

export function truthy(v: Value): boolean {
  if (typeof v === 'string') return v !== '' && v !== 'false';
  return v !== false && v !== 0;
}

interface Fn {
  min: number;
  max: number;
  usage: string;
  run(args: Value[], env: ExpressionEnv): Value;
}

const FUNCTIONS = new Map<string, Fn>([
  ['min', { min: 1, max: 20, usage: 'min(a, b)', run: (a) => Math.min(...a.map(toNumeric)) }],
  ['max', { min: 1, max: 20, usage: 'max(a, b)', run: (a) => Math.max(...a.map(toNumeric)) }],
  ['round', { min: 1, max: 1, usage: 'round(x)', run: (a) => Math.round(toNumeric(a[0])) }],
  ['floor', { min: 1, max: 1, usage: 'floor(x)', run: (a) => Math.floor(toNumeric(a[0])) }],
  ['ceil', { min: 1, max: 1, usage: 'ceil(x)', run: (a) => Math.ceil(toNumeric(a[0])) }],
  ['abs', { min: 1, max: 1, usage: 'abs(x)', run: (a) => Math.abs(toNumeric(a[0])) }],
  [
    'random',
    {
      min: 2,
      max: 2,
      usage: 'random(from, to)',
      run: (a, env) => {
        const lo = Math.ceil(Math.min(toNumeric(a[0]), toNumeric(a[1])));
        const hi = Math.floor(Math.max(toNumeric(a[0]), toNumeric(a[1])));
        return Math.min(hi, lo + Math.floor(env.rng() * (hi - lo + 1)));
      }
    }
  ],
  ['length', { min: 1, max: 1, usage: 'length(text)', run: (a) => String(a[0]).length }],
  ['contains', { min: 2, max: 2, usage: 'contains(text, part)', run: (a) => String(a[0]).includes(String(a[1])) }],
  ['number', { min: 1, max: 1, usage: 'number(x)', run: (a) => toNumeric(a[0]) }],
  ['text', { min: 1, max: 1, usage: 'text(x)', run: (a) => String(a[0]) }]
]);

export const FUNCTION_USAGE = [...FUNCTIONS.values()].map((f) => f.usage);

/** Why a name cannot be used for a variable, or null. */
export function variableNameError(name: string): string | null {
  if (!IDENTIFIER.test(name)) return 'Use letters, digits and _ only, and do not start with a digit.';
  if (WORDS.has(name) || FUNCTIONS.has(name)) return `"${name}" is a reserved word.`;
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

function same(a: Value, b: Value): boolean {
  return typeof a === typeof b ? a === b : String(a) === String(b);
}

function run(e: Expr, env: ExpressionEnv): Value {
  switch (e.t) {
    case 'value':
      return e.v;
    case 'var': {
      const v = env.get(e.name);
      if (v === undefined) throw new ExpressionError(unknownVariable(e.name));
      return v;
    }
    case 'unary':
      return e.op === '!' ? !truthy(run(e.a, env)) : -toNumeric(run(e.a, env));
    case 'call':
      return (FUNCTIONS.get(e.name) as Fn).run(
        e.args.map((a) => run(a, env)),
        env
      );
    case 'binary': {
      const a = run(e.a, env);
      if (e.op === '&&') return truthy(a) && truthy(run(e.b, env));
      if (e.op === '||') return truthy(a) || truthy(run(e.b, env));
      const b = run(e.b, env);
      switch (e.op) {
        case '==':
          return same(a, b);
        case '!=':
          return !same(a, b);
        case '+': {
          if (typeof a !== 'string' && typeof b !== 'string') return toNumeric(a) + toNumeric(b);
          const text = String(a) + String(b);
          if (text.length > MAX_TEXT) throw new ExpressionError('The text is too long.');
          return text;
        }
      }
      if (typeof a === 'string' && typeof b === 'string' && '<=>='.includes(e.op)) {
        return e.op === '<' ? a < b : e.op === '<=' ? a <= b : e.op === '>' ? a > b : a >= b;
      }
      const x = toNumeric(a);
      const y = toNumeric(b);
      if ((e.op === '/' || e.op === '%') && y === 0) throw new ExpressionError('Division by zero.');
      switch (e.op) {
        case '-':
          return x - y;
        case '*':
          return x * y;
        case '/':
          return x / y;
        case '%':
          return x % y;
        case '<':
          return x < y;
        case '<=':
          return x <= y;
        case '>':
          return x > y;
        default:
          return x >= y;
      }
    }
  }
}

function unknownVariable(name: string): string {
  return `Unknown variable "${name}". Put text in quotes: "${name}".`;
}

export function evaluateExpression(src: string, env: ExpressionEnv): Value {
  const value = run(parseExpression(src), env);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new ExpressionError('The result is not a finite number.');
  return value;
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
    for (const name of variablesOf(parseExpression(src), new Set())) if (!known.has(name)) return unknownVariable(name);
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
