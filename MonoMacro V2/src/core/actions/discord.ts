import type { ParamField, Params } from '../types';
import { isRecord, truncate } from '../util';
import { str } from './helpers';
import { moduleAction, output } from './modules';
import { badPairs } from './network';
import { imageNames, quality } from './screen';

/** Images and files of one message. */
const MAX_ATTACHMENTS = 10;

const get = (p: Params, key: string): string => str(p, key, '').trim();
const form = (p: Params): boolean => p.embed === 'form';
const inForm = (field: ParamField): ParamField => ({ ...field, showIf: form });

/** One path per line, or a JSON list as "List folder" returns it. */
function fileList(p: Params): string[] {
  const source = str(p, 'files', '');
  let list = source.split('\n');
  try {
    const parsed: unknown = JSON.parse(source);
    if (Array.isArray(parsed) && parsed.every((f) => typeof f === 'string')) list = parsed;
  } catch {
    // Plain lines
  }
  return list.map((l) => l.trim()).filter(Boolean);
}

function problem(p: Params): string | null {
  const long = (key: string, label: string, max: number): string | null => ([...get(p, key)].length > max ? `${label} can have at most ${max} characters.` : null);
  const link = (key: string, label: string): string | null => (get(p, key) && !/^https?:\/\//.test(get(p, key)) ? `${label} must start with https://.` : null);
  const images = imageNames(p, 'images').length;
  const attached = images + fileList(p).length;

  const embed = (): string | null => {
    const wrong = long('embedTitle', 'The embed title', 256) ?? long('embedText', 'The embed text', 4096) ?? link('embedUrl', 'The embed link') ?? badPairs(p, 'embedFields', ':', 'Embed fields');
    if (wrong) return wrong;
    const fields = str(p, 'embedFields', '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]);
    if (fields.length > 25) return 'An embed can have at most 25 fields.';
    if (fields.some(([name, value]) => !value || [...name].length > 256 || [...value].length > 1024)) return 'Embed fields need a value. Names can have up to 256 characters and values up to 1024.';
    const empty = !['embedTitle', 'embedText', 'embedUrl', 'embedAuthor', 'embedFooter'].some((key) => get(p, key)) && fields.length === 0 && !(images > 0 && p.embedImage === true);
    return long('embedAuthor', 'The embed author', 256) ?? long('embedFooter', 'The embed footer', 2048) ?? (empty ? 'The embed is empty.' : null);
  };
  const json = (): string | null => {
    try {
      const value: unknown = JSON.parse(get(p, 'embedJson'));
      if (Array.isArray(value) ? value.length >= 1 && value.length <= 10 && value.every(isRecord) : isRecord(value)) return null;
    } catch {
      // Same message
    }
    return 'The embed JSON must be an object or a list of up to 10 objects.';
  };

  return (
    (get(p, 'webhook') ? null : 'Choose a webhook.') ??
    long('content', 'The message', 2000) ??
    long('username', 'The name of the sender', 80) ??
    link('avatarUrl', 'The picture of the sender') ??
    (/^\d*$/.test(get(p, 'threadId')) ? null : 'The thread ID consists of digits only.') ??
    (attached > MAX_ATTACHMENTS ? `A message can have at most ${MAX_ATTACHMENTS} images and files.` : null) ??
    (form(p) ? embed() : p.embed === 'json' ? json() : null) ??
    (!get(p, 'content') && p.embed === 'none' && attached === 0 ? 'The message is empty. Add a text, an embed, an image or a file.' : null)
  );
}

function summary(p: Params): string {
  const attached = imageNames(p, 'images').length + fileList(p).length;
  const content = get(p, 'content');
  const what = content ? `"${truncate(content, 40)}"` : p.embed !== 'none' ? 'embed' : attached > 0 ? 'files' : '(nothing)';
  return `Send ${what} to Discord${attached > 0 ? ` with ${attached} attachment(s)` : ''}`;
}

export const discordActions = [
  moduleAction('Discord', {
    type: 'discord.send',
    title: 'Send Discord message',
    description: 'Post a text, embeds, images and files through a webhook.',
    icon: 'discord',
    params: [
      { key: 'webhook', label: 'Webhook', type: 'webhook', help: 'Its address stays encrypted on this computer and is never part of the macro.' },
      { key: 'content', label: 'Message', type: 'textarea', rows: 3, maxLength: 2000, help: 'Up to 2000 characters. Discord formatting such as **bold** works.' },
      { key: 'images', label: 'Images', type: 'images', max: MAX_ATTACHMENTS, help: 'Image variables, for example from "Capture screen".' },
      {
        key: 'imageFormat',
        label: 'Image format',
        type: 'select',
        options: [
          { value: 'png', label: 'PNG (exact)' },
          { value: 'jpeg', label: 'JPEG (small files)' },
          { value: 'webp', label: 'WebP (exact)' }
        ],
        showIf: (p) => imageNames(p, 'images').length > 0
      },
      quality('imageFormat', 'Lower values make smaller files.', (p) => imageNames(p, 'images').length > 0),
      { key: 'files', label: 'Files', type: 'textarea', rows: 2, maxLength: 20_000, placeholder: 'C:\\Data\\report.pdf', help: 'One full path per line. The folders have to be allowed under Settings > File access. Up to 10 images and files together.' },
      {
        key: 'embed',
        label: 'Embed',
        type: 'select',
        options: [
          { value: 'none', label: 'None' },
          { value: 'form', label: 'Fill in here' },
          { value: 'json', label: 'JSON' }
        ]
      },
      inForm({ key: 'embedTitle', label: 'Embed title', type: 'text', maxLength: 256 }),
      inForm({ key: 'embedText', label: 'Embed text', type: 'textarea', rows: 3, maxLength: 4096 }),
      inForm({ key: 'embedUrl', label: 'Embed link', type: 'text', placeholder: 'https://example.com', help: 'Opens when someone clicks the title.', maxLength: 2000 }),
      inForm({ key: 'embedColor', label: 'Embed colour', type: 'color' }),
      inForm({ key: 'embedFields', label: 'Embed fields', type: 'textarea', rows: 3, maxLength: 20_000, placeholder: 'Name: value', help: 'One per line, up to 25.' }),
      inForm({ key: 'embedInline', label: 'Fields side by side', type: 'checkbox' }),
      inForm({ key: 'embedAuthor', label: 'Embed author', type: 'text', maxLength: 256 }),
      inForm({ key: 'embedFooter', label: 'Embed footer', type: 'text', maxLength: 2048 }),
      { key: 'embedImage', label: 'Show the first image in the embed', type: 'checkbox', showIf: (p) => form(p) && imageNames(p, 'images').length > 0 },
      inForm({ key: 'embedTime', label: 'Show the time', type: 'checkbox' }),
      { key: 'embedJson', label: 'Embed JSON', type: 'textarea', rows: 5, maxLength: 100_000, placeholder: '{"title": "Hello"}', help: "One embed or a list of up to 10, in Discord's own format. Use attachment://image1.png for the first image.", showIf: (p) => p.embed === 'json' },
      { key: 'username', label: 'Name of the sender', type: 'text', placeholder: 'Name of the webhook', maxLength: 80 },
      { key: 'avatarUrl', label: 'Picture of the sender', type: 'text', placeholder: 'https://example.com/picture.png', help: 'Address of an image on the web. Empty: picture of the webhook.', maxLength: 2000 },
      { key: 'mentions', label: 'Notify mentioned people', type: 'checkbox', help: 'If off, @everyone and other mentions in the text notify nobody.' },
      { key: 'threadId', label: 'Thread ID', type: 'text', placeholder: 'Empty: the channel itself', maxLength: 30 },
      { key: 'timeoutMs', label: 'Timeout', type: 'number', min: 100, max: 3_600_000, step: 1000, unit: 'ms', integer: true, help: 'Longest time without any progress.' },
      { key: 'retries', label: 'Retries', type: 'number', min: 0, max: 10, step: 1, integer: true, help: 'If Discord cannot be reached. A message is never repeated if it may have arrived. Waiting for rate limits does not count.' },
      output('result', 'Store message ID in', 'text')
    ],
    defaults: {
      webhook: '',
      content: '',
      images: [],
      imageFormat: 'png',
      quality: 85,
      files: '',
      embed: 'none',
      embedTitle: '',
      embedText: '',
      embedUrl: '',
      embedColor: '#5865f2',
      embedFields: '',
      embedInline: false,
      embedAuthor: '',
      embedFooter: '',
      embedImage: true,
      embedTime: false,
      embedJson: '',
      username: '',
      avatarUrl: '',
      mentions: false,
      threadId: '',
      timeoutMs: 30_000,
      retries: 2,
      result: ''
    },
    summary,
    validate: problem
  })
];
