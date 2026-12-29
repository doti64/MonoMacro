/**
 * The steps of the built-in modules are described twice: here for the editor
 * and in crates/core/src/modules.rs for running them. This writes the editor's
 * view to a file that `cargo test` compares with the other one. After a
 * change, update it with `npx vitest run -u`.
 */
import { expect, it } from 'vitest';
import { discordActions, fileActions, networkActions, screenActions, visionActions } from '@core/actions';
import { expressionError } from '@core/expressions';
import type { Params } from '@core/types';

const URL = 'https://user:pw@example.com:8080/a/b?token=secret#x';
const CASES: Params[] = [
  {},
  { path: '  ', url: ' ', connection: '' },
  { path: 'C:\\Data\\file.txt', to: 'D:\\x', url: URL, method: 'PUT', connection: ' main ', field: 'f', text: 'hi' },
  { path: `C:\\${'long name\\'.repeat(9)}ä€.txt`, to: 'C:/b', url: `ws://example.com/${'a'.repeat(80)}`, mode: 'append', permanent: true },
  { path: 'a', to: 'b', url: 'HTTP://example.com', headers: 'no separator', query: '=x' },
  { path: 'a', to: 'b', url: 'wss://example.com', headers: ': x', format: 'raw', field: '' },
  { path: 'a', url: URL, query: 'a=1\n\n b = 2 ', headers: 'A: b: c\r\nB:', bodyType: 'json', body: '{"a": 1}', field: '' },
  { path: 'a', url: URL, query: 'a', bodyType: 'json', body: '{' },
  { path: 'a', url: URL, bodyType: 'form', body: 'a=1\nb' },
  { path: 'a', url: 'ftp://example.com' }
];

const HOOK = { webhook: 'hook_1' };
const FORM = { ...HOOK, embed: 'form' };
/** Only for these steps. */
const MORE: Record<string, Params[]> = {
  'http.request': [{ url: 'https://discord.com/api/webhooks/123/Secret_-1/slack?x=1' }, { url: 'https://discord.com/api/webhooks/Secret' }],
  'screen.capture': [{ area: 'monitor', monitor: 2 }, { area: 'region', x: -10, y: 5.4 }, { area: 'region', width: 0 }],
  'image.resize': [{ image: ['shot'] }, { image: ['shot'], mode: 'percent' }, { image: ['shot'], mode: 'exact' }, { image: ['shot'], mode: 'exact', width: 32768, height: 32768 }],
  'image.save': [{ image: ['a'], path: 'C:\\x\\y.JPG' }, { image: ['a'], path: 'C:\\x.png\\y' }, { image: ['a'], path: 'y', format: 'webp' }, { image: ['a'] }, { path: 'a.png' }, { image: ['a'], path: 'y.gif' }],
  'vision.create': [{ model: ' ', sizes: 'flexible' }],
  'vision.add': [{ image: ['a'] }, { image: ['a'], label: ' coin ' }, { image: ['a'], what: 'background' }, { image: ['a'], label: 'coin', model: '' }],
  'vision.save': [{ path: 'a', model: ' ' }],
  'vision.detect': [{ image: ['a'] }, { image: ['a'], labels: 'coin\r\n\n gem ' }, { image: ['a'], labels: '["coin", "gem"]' }, { image: ['a'], labels: 'a long label\n'.repeat(9) }, { image: ['a'], model: '' }],
  'discord.send': [
    HOOK,
    { ...HOOK, content: ' Hello\nthere, this is a rather long text for a card ' },
    { ...HOOK, content: '😀'.repeat(2000) },
    { ...HOOK, content: 'x'.repeat(2001) },
    { ...HOOK, images: ['a', 'b'] },
    { ...HOOK, images: ['a', 'b'], files: Array(9).fill('x').join('\n') },
    { ...HOOK, files: '["C:\\\\a.txt", " "]' },
    { ...HOOK, files: ' a \r\n\n[b' },
    { ...HOOK, content: 'x', username: 'x'.repeat(81) },
    { ...HOOK, content: 'x', avatarUrl: 'x' },
    { ...HOOK, content: 'x', threadId: '12a' },
    FORM,
    { ...FORM, images: ['a'] },
    { ...FORM, images: ['a'], embedImage: false },
    { ...FORM, embedTitle: 'x'.repeat(257) },
    { ...FORM, embedUrl: 'example.com' },
    { ...FORM, embedFields: 'a: b\nc' },
    { ...FORM, embedFields: 'a:' },
    { ...FORM, embedFields: 'a: b: c' },
    { ...FORM, embedFields: Array(26).fill('a: b').join('\n') },
    { ...FORM, embedFooter: 'x', embedAuthor: 'y'.repeat(257) },
    { ...FORM, embedFooter: 'x' },
    { ...HOOK, embed: 'json', embedJson: '{"title": "x"}' },
    { ...HOOK, embed: 'json', embedJson: '[]' },
    { ...HOOK, embed: 'json', embedJson: '[1]' },
    { ...HOOK, embed: 'json', embedJson: '{' }
  ]
};

const EXPRESSIONS = ['json(a)', 'json(a, "b", 1)', 'json_count(a, "x")', 'json_count()', 'is_json(a)', 'is_json(a, 1)', 'quote(a)', 'quote()', 'encode(a)', 'encode(a, a)', 'json + 1', 'json(json)', 'jsn(a)', 'min()', 'random(1)'];

it('matches the engine', async () => {
  const actions = [...fileActions, ...networkActions, ...screenActions, ...discordActions, ...visionActions].map((def) => ({
    type: def.type,
    title: def.title,
    defaults: def.defaults(),
    params: def.params.map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type === 'textarea' ? 'text' : f.type,
      ...(f.type === 'select' ? { options: f.options.map((o) => o.value) } : f.type === 'number' ? { min: f.min, max: f.max } : f.type === 'images' ? { max: f.max } : f.type === 'output' ? { image: f.valueType === 'image' } : {})
    })),
    cases: [...CASES, ...(MORE[def.type] ?? [])].map((given) => {
      const params = { ...def.defaults(), ...given };
      return { params: given, summary: def.summary(params), problem: def.validate?.(params) ?? null };
    })
  }));
  const expressions = EXPRESSIONS.map((src) => ({ src, problem: expressionError(src, new Set(['a', 'json'])) }));
  await expect(JSON.stringify({ actions, expressions }, null, 1) + '\n').toMatchFileSnapshot('../crates/core/tests/fixtures/modules.json');
});
