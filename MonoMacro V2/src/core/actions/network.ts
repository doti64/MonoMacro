import type { ParamField, Params } from '../types';
import { maskWebhooks, truncate } from '../util';
import { shortPath } from './files';
import { str } from './helpers';
import { moduleAction, output, required } from './modules';

const url = (placeholder = 'https://example.com/api'): ParamField => ({ key: 'url', label: 'Address', type: 'text', placeholder, help: 'The site has to be allowed under Settings > Network access.', maxLength: 4000 });
const query: ParamField = { key: 'query', label: 'Query parameters', type: 'textarea', rows: 2, placeholder: 'name=value', help: 'One per line. Added to the address.', maxLength: 20_000 };
const headers: ParamField = { key: 'headers', label: 'Headers', type: 'textarea', rows: 2, placeholder: 'Name: value', help: 'One per line. Keys and passwords written here are saved in the macro and in files exported from it.', maxLength: 20_000 };
const timeout = (help: string): ParamField => ({ key: 'timeoutMs', label: 'Timeout', type: 'number', min: 100, max: 3_600_000, step: 1000, unit: 'ms', integer: true, help });
const retries: ParamField = { key: 'retries', label: 'Retries', type: 'number', min: 0, max: 10, step: 1, integer: true, help: 'After connection problems and temporary server errors, with growing pauses. POST and PATCH are only repeated if the server did not process them.' };
const failOnStatus: ParamField = { key: 'failOnStatus', label: 'Fail on error status', type: 'checkbox', help: 'Status 400 and above counts as a failure.' };
const connection: ParamField = { key: 'connection', label: 'Connection name', type: 'text', placeholder: 'main', maxLength: 60 };
const path = (label: string): ParamField => ({ key: 'path', label, type: 'text', placeholder: 'C:\\Data\\file.zip', help: 'Write the full path. The folder has to be allowed under Settings > File access.', maxLength: 2000 });
const status = output('status', 'Store status code in', 'number');

/** The address without the parts that may contain secrets. */
function shortUrl(p: Params): string {
  const plain = maskWebhooks(
    str(p, 'url', '')
      .trim()
      .split(/[?#]/)[0]
      .replace(/^([^/]*:\/\/)[^/]*@/, '$1')
  );
  return plain ? truncate(plain, 60) : '(no address)';
}

function badUrl(p: Params, schemes: [string, string]): string | null {
  const text = str(p, 'url', '').trim();
  if (!text) return 'Enter an address.';
  return schemes.some((s) => text.toLowerCase().startsWith(s)) ? null : `The address must start with ${schemes[0]} or ${schemes[1]}.`;
}

export function badPairs(p: Params, key: string, separator: string, label: string): string | null {
  const lines = str(p, key, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const ok = lines.every((l) => l.includes(separator) && l.split(separator)[0].trim() !== '');
  return ok ? null : `${label}: write one "name${separator === ':' ? ': ' : separator}value" per line.`;
}

const badTarget = (p: Params): string | null => badUrl(p, ['https://', 'http://']) ?? badPairs(p, 'query', '=', 'Query parameters') ?? badPairs(p, 'headers', ':', 'Headers');
const needName = (p: Params): string | null => required(p, { connection: 'Enter a connection name.' });

function badBody(p: Params): string | null {
  if (p.bodyType === 'form') return badPairs(p, 'body', '=', 'Body content');
  if (p.bodyType !== 'json') return null;
  try {
    JSON.parse(str(p, 'body', ''));
    return null;
  } catch {
    return 'The body is not valid JSON.';
  }
}

export const networkActions = [
  moduleAction('Network', {
    type: 'http.request',
    title: 'HTTP request',
    description: 'Call a web address or API and store the answer in variables.',
    icon: 'http',
    params: [
      { key: 'method', label: 'Method', type: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m })) },
      url(),
      query,
      headers,
      {
        key: 'bodyType',
        label: 'Body',
        type: 'select',
        options: [
          { value: 'none', label: 'None' },
          { value: 'json', label: 'JSON' },
          { value: 'form', label: 'Form fields' },
          { value: 'text', label: 'Text' }
        ]
      },
      {
        key: 'body',
        label: 'Body content',
        type: 'textarea',
        rows: 4,
        maxLength: 100_000,
        help: 'Form fields: one name=value per line. With f(x), quote(text) turns text into a JSON string: "{\\"name\\": " + quote(name) + "}"',
        showIf: (p) => p.bodyType !== 'none'
      },
      timeout('For the whole request.'),
      retries,
      failOnStatus,
      output('result', 'Store answer in', 'text', 'Up to 4 MB. Read JSON with json(answer, "items[0].name").'),
      status
    ],
    defaults: { method: 'GET', url: '', query: '', headers: '', bodyType: 'none', body: '', timeoutMs: 30_000, retries: 0, failOnStatus: true, result: '', status: '' },
    summary: (p) => `${str(p, 'method', 'GET')} ${shortUrl(p)}`,
    validate: (p) => badTarget(p) ?? badBody(p)
  }),
  moduleAction('Network', {
    type: 'http.download',
    title: 'Download file',
    description: 'Save a file from the web. The file only appears once it is complete.',
    icon: 'download',
    params: [
      url('https://example.com/file.zip'),
      query,
      headers,
      path('Save as'),
      { key: 'overwrite', label: 'Replace existing file', type: 'checkbox', help: 'Needs full access to the folder.' },
      { key: 'maxMb', label: 'Largest size', type: 'number', min: 1, max: 1_000_000, step: 100, unit: 'MB', integer: true },
      timeout('Longest time without receiving anything.'),
      retries
    ],
    defaults: { url: '', query: '', headers: '', path: '', overwrite: false, maxMb: 1000, timeoutMs: 30_000, retries: 0 },
    summary: (p) => `Download ${shortUrl(p)} → ${shortPath(p, 'path')}`,
    validate: (p) => badTarget(p) ?? required(p, { path: 'Enter a path.' })
  }),
  moduleAction('Network', {
    type: 'http.upload',
    title: 'Upload file',
    description: 'Send a file to a web address.',
    icon: 'upload',
    params: [
      { key: 'method', label: 'Method', type: 'select', options: ['POST', 'PUT'].map((m) => ({ value: m, label: m })) },
      url('https://example.com/upload'),
      query,
      headers,
      path('File'),
      {
        key: 'format',
        label: 'Send as',
        type: 'select',
        options: [
          { value: 'form', label: 'Form (multipart)' },
          { value: 'raw', label: 'Only the file content' }
        ]
      },
      { key: 'field', label: 'Form field', type: 'text', placeholder: 'file', maxLength: 200, showIf: (p) => p.format !== 'raw' },
      timeout('Longest time without progress.'),
      failOnStatus,
      output('result', 'Store answer in', 'text'),
      status
    ],
    defaults: { method: 'POST', url: '', query: '', headers: '', path: '', format: 'form', field: 'file', timeoutMs: 30_000, failOnStatus: true, result: '', status: '' },
    summary: (p) => `Upload ${shortPath(p, 'path')} → ${shortUrl(p)}`,
    validate: (p) => badTarget(p) ?? required(p, { path: 'Enter a path.' }) ?? (p.format === 'raw' ? null : required(p, { field: 'Enter the name of the form field.' }))
  }),
  moduleAction('Network', {
    type: 'ws.open',
    title: 'Open WebSocket',
    description: 'Connect to a WebSocket server. The connection stays open until it is closed or the macro ends.',
    icon: 'socket-open',
    params: [url('wss://example.com/socket'), headers, { ...connection, help: 'The other WebSocket steps use this name.' }, timeout('For connecting.')],
    defaults: { url: '', headers: '', connection: 'main', timeoutMs: 30_000 },
    summary: (p) => `Connect "${str(p, 'connection', '').trim()}" to ${shortUrl(p)}`,
    validate: (p) => badUrl(p, ['wss://', 'ws://']) ?? badPairs(p, 'headers', ':', 'Headers') ?? needName(p)
  }),
  moduleAction('Network', {
    type: 'ws.send',
    title: 'Send WebSocket message',
    description: 'Send text over an open WebSocket connection.',
    icon: 'socket-send',
    params: [connection, { key: 'text', label: 'Message', type: 'textarea', rows: 3, maxLength: 100_000 }],
    defaults: { connection: 'main', text: '' },
    summary: (p) => `Send to "${str(p, 'connection', '').trim()}"`,
    validate: needName
  }),
  moduleAction('Network', {
    type: 'ws.receive',
    title: 'Wait for WebSocket message',
    description: 'Take the next message of a connection. Up to 1000 messages wait until a step takes them.',
    icon: 'socket-receive',
    params: [
      connection,
      { key: 'timeoutMs', label: 'Wait at most', type: 'number', min: 0, max: 86_400_000, step: 1000, unit: 'ms', integer: true, help: '0 waits without a limit. The step fails when the time is up or the connection is lost.' },
      output('result', 'Store message in', 'text')
    ],
    defaults: { connection: 'main', timeoutMs: 0, result: '' },
    summary: (p) => `Wait for message on "${str(p, 'connection', '').trim()}"`,
    validate: needName
  }),
  moduleAction('Network', {
    type: 'ws.close',
    title: 'Close WebSocket',
    description: 'Close a WebSocket connection.',
    icon: 'socket-close',
    params: [connection],
    defaults: { connection: 'main' },
    summary: (p) => `Close "${str(p, 'connection', '').trim()}"`,
    validate: needName
  })
];
