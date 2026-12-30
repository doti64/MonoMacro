/**
 * The steps of the built-in modules are described twice: here for the editor
 * and in crates/core/src/modules.rs for running them. This writes the editor's
 * view to a file that `cargo test` compares with the other one. After a
 * change, update it with `npx vitest run -u`.
 */
import { expect, it } from 'vitest';
import { colorActions, discordActions, fileActions, memoryActions, networkActions, screenActions, taskActions, visionActions } from '@core/actions';
import { FUNCTION_USAGE, expressionError } from '@core/expressions';
import { TAGS, textParts } from '@core/tags';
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
  'color.find': [{ area: 'monitor', monitor: 2, color: '0F0' }, { area: 'region', x: -10, y: 5.4, tolerance: 0 }, { area: 'region', height: 0 }],
  'color.wait': [{ until: 'disappears' }, { area: 'region', width: 0 }],
  'color.measure': [{ area: 'region' }],
  'color.get': [{ at: 'cursor' }],
  'task.wait': [{ task: ' Watch ' }, { task: 'x'.repeat(50), timeoutMs: 1500 }],
  'task.stop': [{ task: 'Watch "it"' }],
  'vision.create': [{ model: ' ', sizes: 'flexible' }],
  'vision.add': [{ image: ['a'] }, { image: ['a'], label: ' coin ' }, { image: ['a'], what: 'background' }, { image: ['a'], label: 'coin', model: '' }],
  'vision.save': [{ path: 'a', model: ' ' }],
  'vision.detect': [{ image: ['a'] }, { image: ['a'], labels: 'coin\r\n\n gem ' }, { image: ['a'], labels: '["coin", "gem"]' }, { image: ['a'], labels: 'a long label\n'.repeat(9) }, { image: ['a'], model: '' }],
  'memory.select': [{ app: ' game.exe ' }, { app: 'game.exe', process: '' }],
  'memory.read': [
    ...['0x7FF612345678', ' 65536 ', 'game.exe+0x1A2B', 'notepad++.exe + 0X1a', '', '0x', '7FF6', '-1', '+5', 'game.exe', 'game.exe+-1', 'a\\b.dll+1', '1e9', '0', '0xFFFF', '0x7FFFFFFFFFFF', '0x800000000000', '0xFFFFFFFFFFFFFFFF', '9'.repeat(20), '9'.repeat(21), 'a.exe+0x800000000000', `${'long '.repeat(12)}.dll+1`].map((address) => ({ address })),
    { address: 'game.exe+0', process: ' ' }
  ],
  'memory.monitor': [{ address: 'a.exe+1', dataType: 'text', when: 'increases' }, { address: 'a.exe+1', dataType: 'float', when: 'decreases' }, { address: 'a.exe+1', dataType: 'pointer', when: 'decreases' }, { monitor: '' }],
  'memory.wait': [{ monitor: ' hp ' }, { monitor: ' ' }],
  'memory.stop': [{ monitor: ' hp ' }],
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

const EXPRESSIONS = ['json(a)', 'json(a, "b", 1)', 'json_count(a, "x")', 'json_count()', 'is_json(a)', 'is_json(a, 1)', 'quote(a)', 'quote()', 'encode(a)', 'encode(a, a)', 'json + 1', 'json(json)', 'jsn(a)', 'min()', 'random(1)', 'Time + date + 1', 'time24(a)', 'Times',
  ...FUNCTION_USAGE.map((usage) => usage.replace(/\(.*/, '()')), ...FUNCTION_USAGE.map((usage) => usage.replace(/\(.*/, `(${Array(30).fill('a').join()})`))];

const TEXTS = ['', 'plain', '${Time}', 'At ${ time }, ${a}${json}!', '$${1 + 1} \\${Date}', '${', '${}', '${Tmie}', '${Time', '${it\'s}', '${foo ${Year}}', '${replace(a, "}", \'\\\'\')}x', '😀${a}😀', '`${HOME}/${Date}`', `\${${'1'.repeat(1000)}}`, `\${${'1'.repeat(1001)}}`, `\${"${'😀'.repeat(499)}"}`, `\${"${'😀'.repeat(500)}"}`];

it('matches the engine', async () => {
  const actions = [...fileActions, ...networkActions, ...screenActions, ...colorActions, ...discordActions, ...visionActions, ...taskActions, ...memoryActions].map((def) => ({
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
  const known = new Set(['a', 'json']);
  const texts = TEXTS.map((text) => ({ text, parts: textParts(text, known) }));
  const expressions = EXPRESSIONS.map((src) => ({ src, problem: expressionError(src, new Set(['a', 'json'])) }));
  await expect(JSON.stringify({ actions, expressions, tags: TAGS.map((t) => t.name), texts }, null, 1) + '\n').toMatchFileSnapshot('../crates/core/tests/fixtures/modules.json');
});
