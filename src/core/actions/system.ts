import type { ActionDefinition } from '../types';
import { truncate } from '../util';
import { str } from './helpers';
import { IN_PORT, NEXT_PORT, defineAction } from './registry';

const openAction = defineAction({
  type: 'system.open',
  title: 'Open file or URL',
  category: 'System',
  description: 'Open a URL in the default browser or launch a file / application with its default handler.',
  icon: 'open',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [
    { key: 'target', label: 'File, app or URL', type: 'text', placeholder: 'https://example.com or C:\\Tools\\launcher.exe', maxLength: 1000, help: 'Web addresses open in the default browser. Anything else is opened with its default Windows handler.' }
  ],
  defaults: () => ({ target: '' }),
  summary: (p) => `Open ${truncate(str(p, 'target', ''), 44) || '(nothing)'}`,
  validate: (p) => (str(p, 'target', '').trim().length === 0 ? 'Enter a file path or URL to open.' : null),
  estimateMs: () => 0,
  async execute(ctx, p) {
    const target = str(p, 'target', '').trim();
    if (!target) throw new Error('Enter a file path or URL to open.');
    await ctx.system.open(target);
  }
});

const clipboardAction = defineAction({
  type: 'system.clipboard',
  title: 'Copy to clipboard',
  category: 'System',
  description: 'Replace the clipboard contents with a piece of text. Combine with Press key (Ctrl+V) to paste it.',
  icon: 'clipboard',
  role: 'action',
  inputs: [IN_PORT],
  outputs: [NEXT_PORT],
  params: [{ key: 'text', label: 'Text', type: 'textarea', placeholder: 'Text to place on the clipboard…', rows: 3, maxLength: 20_000 }],
  defaults: () => ({ text: '' }),
  summary: (p) => {
    const text = str(p, 'text', '');
    return text.length === 0 ? 'Copy to clipboard (empty)' : `Copy "${truncate(text, 36)}" to clipboard`;
  },
  validate: (p) => (str(p, 'text', '').length === 0 ? 'Enter the text to copy.' : null),
  estimateMs: () => 0,
  async execute(ctx, p) {
    await ctx.system.clipboardWrite(str(p, 'text', ''));
  }
});

export const systemActions: ActionDefinition[] = [openAction, clipboardAction];
