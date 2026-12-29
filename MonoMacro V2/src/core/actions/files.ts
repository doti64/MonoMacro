import type { ParamField, Params } from '../types';
import { bool, str } from './helpers';
import { moduleAction, output, required } from './modules';

const ALLOWED = 'Write the full path. The folder has to be allowed under Settings > File access.';
const path = (label = 'Path', placeholder = 'C:\\Data\\file.txt', help = ALLOWED): ParamField => ({ key: 'path', label, type: 'text', placeholder, help, maxLength: 2000 });
const to: ParamField = { key: 'to', label: 'To', type: 'text', placeholder: 'C:\\Data\\copy.txt', help: 'Full path including the new name.', maxLength: 2000 };
const overwrite: ParamField = { key: 'overwrite', label: 'Replace existing file', type: 'checkbox', help: 'Needs full access to the folder. Folders are never replaced.' };
const pattern: ParamField = { key: 'pattern', label: 'Name filter', type: 'text', placeholder: '*.txt; *.csv', help: '* stands for any text, ? for one character. Separate several filters with ;', maxLength: 500 };
const recursive: ParamField = { key: 'recursive', label: 'Include subfolders', type: 'checkbox' };
const kind = (label: string): ParamField => ({
  key: 'what',
  label,
  type: 'select',
  options: [
    { value: 'any', label: 'Files and folders' },
    { value: 'file', label: 'Files only' },
    { value: 'folder', label: 'Folders only' }
  ]
});

/** The end of a path says more than its beginning. */
export function shortPath(p: Params, key: string): string {
  const chars = [...str(p, key, '').trim()];
  if (chars.length === 0) return '(nothing)';
  return chars.length > 44 ? `…${chars.slice(-43).join('')}` : chars.join('');
}

const needPath = (p: Params): string | null => required(p, { path: 'Enter a path.' });
const needBoth = (p: Params): string | null => required(p, { path: 'Enter a path.', to: 'Enter the new path.' });

export const fileActions = [
  moduleAction('Files', {
    type: 'file.read',
    title: 'Read file',
    description: 'Load a text file into a variable.',
    icon: 'file-read',
    params: [path(), output('result', 'Store text in', 'text', 'Up to 4 MB.')],
    defaults: { path: '', result: '' },
    summary: (p) => `Read ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.write',
    title: 'Write file',
    description: 'Save text to a new file, add it to the end of a file or replace a file.',
    icon: 'file-write',
    params: [
      path(),
      { key: 'text', label: 'Text', type: 'textarea', rows: 4, maxLength: 100_000, help: 'Press Enter at the end to add a line break.' },
      {
        key: 'mode',
        label: 'If the file exists',
        type: 'select',
        options: [
          { value: 'create', label: 'Fail and keep the file' },
          { value: 'append', label: 'Add to the end' },
          { value: 'overwrite', label: 'Replace it (needs full access)' }
        ]
      }
    ],
    defaults: { path: '', text: '', mode: 'create' },
    summary: (p) => `${str(p, 'mode', '') === 'append' ? 'Append to' : 'Write'} ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.copy',
    title: 'Copy file or folder',
    description: 'Copy a file, or a folder with everything in it.',
    icon: 'file-copy',
    params: [path('From'), to, overwrite],
    defaults: { path: '', to: '', overwrite: false },
    summary: (p) => `Copy ${shortPath(p, 'path')} → ${shortPath(p, 'to')}`,
    validate: needBoth
  }),
  moduleAction('Files', {
    type: 'file.move',
    title: 'Move or rename',
    description: 'Give a file or folder a new name or place.',
    icon: 'file-move',
    params: [path('From', undefined, 'Needs full access to the folder.'), to, overwrite],
    defaults: { path: '', to: '', overwrite: false },
    summary: (p) => `Move ${shortPath(p, 'path')} → ${shortPath(p, 'to')}`,
    validate: needBoth
  }),
  moduleAction('Files', {
    type: 'file.delete',
    title: 'Delete file or folder',
    description: 'Move a file or folder to the recycle bin, or delete it permanently.',
    icon: 'file-delete',
    params: [
      path('Path', undefined, 'Needs full access to the folder.'),
      { key: 'contents', label: 'Delete folders with their contents', type: 'checkbox', help: 'Otherwise only empty folders are deleted.' },
      { key: 'permanent', label: 'Skip the recycle bin', type: 'checkbox', help: 'This cannot be undone.' }
    ],
    defaults: { path: '', contents: false, permanent: false },
    summary: (p) => `Delete ${shortPath(p, 'path')}${bool(p, 'permanent', false) ? ' permanently' : ''}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.mkdir',
    title: 'Create folder',
    description: 'Create a folder and the folders around it. Does nothing if it exists.',
    icon: 'folder-new',
    params: [path('Path', 'C:\\Data\\Reports')],
    defaults: { path: '' },
    summary: (p) => `Create folder ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.exists',
    title: 'Check if file exists',
    description: 'Find out whether a file or folder exists.',
    icon: 'file-check',
    params: [path(), kind('Look for'), output('result', 'Store result in', 'boolean', 'true or false')],
    defaults: { path: '', what: 'any', result: '' },
    summary: (p) => `Check ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.list',
    title: 'List folder',
    description: 'Get the files and folders in a folder.',
    icon: 'folder-list',
    params: [
      path('Folder', 'C:\\Data'),
      pattern,
      kind('List'),
      recursive,
      output('result', 'Store list in', 'text', 'Full paths, sorted by name. json(list, 0) is the first one, json(list, i) the one at position i.'),
      output('count', 'Store number in', 'number')
    ],
    defaults: { path: '', pattern: '*', what: 'any', recursive: false, result: '', count: '' },
    summary: (p) => `List ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.info',
    title: 'Get file details',
    description: 'Get the size, dates and type of a file or folder.',
    icon: 'file-info',
    params: [path(), output('result', 'Store details in', 'text', 'E.g. json(info, "size"). Also: name, type, modified, created, ageSeconds, readOnly.')],
    defaults: { path: '', result: '' },
    summary: (p) => `Details of ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Files', {
    type: 'file.watch',
    title: 'Wait for folder change',
    description: 'Wait until something changes in a folder. In a loop, changes between two waits are not missed.',
    icon: 'folder-watch',
    params: [
      path('Folder', 'C:\\Data'),
      pattern,
      {
        key: 'change',
        label: 'Change',
        type: 'select',
        options: [
          { value: 'any', label: 'Any change' },
          { value: 'created', label: 'Created' },
          { value: 'modified', label: 'Modified' },
          { value: 'deleted', label: 'Deleted' },
          { value: 'renamed', label: 'Renamed' }
        ]
      },
      recursive,
      { key: 'timeoutMs', label: 'Wait at most', type: 'number', min: 0, max: 86_400_000, step: 1000, unit: 'ms', integer: true, help: '0 waits without a limit. The step fails when the time is up.' },
      output('result', 'Store path in', 'text')
    ],
    defaults: { path: '', pattern: '*', change: 'any', recursive: false, timeoutMs: 0, result: '' },
    summary: (p) => `Watch ${shortPath(p, 'path')}`,
    validate: needPath
  })
];
