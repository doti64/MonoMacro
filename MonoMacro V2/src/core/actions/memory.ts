/**
 * Steps of the optional memory module. They can only read. The library shows
 * them once memory access is turned on in the settings.
 * Rust counterpart: crates/core/src/modules/memory.rs.
 */
import type { ParamField, Params, ValueType } from '../types';
import { truncate } from '../util';
import { str } from './helpers';
import { moduleAction, output, required } from './modules';

export const MEMORY = 'Memory';

const MIN_ADDRESS = 0x10000;
const MAX_ADDRESS = 0x7fffffffffff;

/** Why an address cannot be used, or null. */
export function addressProblem(source: string): string | null {
  const FORM = 'Enter an address such as 0x7FF612345678 or game.exe+0x1A2B.';
  // The name itself can contain a plus.
  const plus = source.lastIndexOf('+');
  const module = source.slice(0, Math.max(plus, 0)).trim();
  const digits = source.slice(plus + 1).trim();
  if (plus >= 0 && (!module || [...module].length > 260 || /[\\/:*?"<>|\0-\x1f]/.test(module))) return FORM;
  if (!/^(0x[0-9a-f]{1,16}|\d{1,20})$/i.test(digits)) return FORM;
  const n = Number(digits);
  return n <= MAX_ADDRESS && (plus >= 0 || n >= MIN_ADDRESS) ? null : 'The address is outside the memory of a program.';
}

const TYPES: Array<[string, string]> = [
  ['int8', 'Whole number, 1 byte (int8)'],
  ['uint8', 'Whole number, 1 byte, no minus (uint8)'],
  ['int16', 'Whole number, 2 bytes (int16)'],
  ['uint16', 'Whole number, 2 bytes, no minus (uint16)'],
  ['int32', 'Whole number, 4 bytes (int32)'],
  ['uint32', 'Whole number, 4 bytes, no minus (uint32)'],
  ['int64', 'Whole number, 8 bytes (int64)'],
  ['uint64', 'Whole number, 8 bytes, no minus (uint64)'],
  ['float', 'Decimal number, 4 bytes (float)'],
  ['double', 'Decimal number, 8 bytes (double)'],
  ['boolean', 'true or false, 1 byte'],
  ['pointer', 'Address of something else (pointer)'],
  ['text', 'Text, UTF-8'],
  ['text16', 'Text, UTF-16'],
  ['bytes', 'Raw bytes']
];

const hasLength = (p: Params): boolean => ['text', 'text16', 'bytes'].includes(str(p, 'dataType', ''));
const isNumber = (p: Params): boolean => /^(u?int\d+|float|double)$/.test(str(p, 'dataType', ''));
/** What a new variable for the value should be. */
const valueTypeOf = (p: Params): ValueType => (p.dataType === undefined || isNumber(p) ? 'number' : p.dataType === 'boolean' ? 'boolean' : 'text');

const process: ParamField = { key: 'process', label: 'Process name', type: 'text', placeholder: 'main', maxLength: 60, help: 'The name that you gave the process in “Select process”.' };
const monitor = (help?: string): ParamField => ({ key: 'monitor', label: 'Monitor name', type: 'text', placeholder: 'main', maxLength: 60, help });
const place: ParamField[] = [
  { key: 'address', label: 'Address', type: 'text', placeholder: 'game.exe+0x1A2B', maxLength: 300, help: 'game.exe+0x1A2B counts from the start of a program file and works after a restart. An address like 0x7FF612345678 is only valid until the program ends.' },
  { key: 'dataType', label: 'Data type', type: 'select', options: TYPES.map(([value, label]) => ({ value, label })) },
  { key: 'length', label: 'Most bytes', type: 'number', min: 1, max: 4096, step: 16, unit: 'B', integer: true, showIf: hasLength, help: 'A text ends earlier if it contains a zero. UTF-16 needs two bytes per character.' }
];

const changed = output('changed', 'Store whether it changed in', 'boolean', 'true or false, for an If step.');
const values = (first: string, showDifference?: (p: Params) => boolean): ParamField[] => [
  { ...output('previous', 'Store previous value in', 'number', first), valueTypeOf } as ParamField,
  { ...output('difference', 'Store difference in', 'number', 'New value minus previous value. Only for numbers.'), showIf: showDifference },
  output('result', 'Store all details in', 'text', 'JSON with value, previous, changed, difference, type, address and process. Read it with json(details, "value").')
];
const value = { ...output('value', 'Store value in', 'number', 'Numbers above 9007199254740992 keep all digits only in a text variable.'), valueTypeOf } as ParamField;

const where = (p: Params): string => `${str(p, 'dataType', '')} at ${truncate(str(p, 'address', ''), 44) || '(no address)'}`;
const name = (p: Params): string => truncate(str(p, 'monitor', ''), 44);

const needPlace = (p: Params): string | null => required(p, { process: 'Enter a process name.' }) ?? addressProblem(str(p, 'address', ''));

export const memoryActions = [
  moduleAction(MEMORY, {
    type: 'memory.select',
    title: 'Select process',
    description: 'Choose the running application whose memory the next steps read.',
    icon: 'memory-select',
    params: [
      { key: 'app', label: 'Application', type: 'app' },
      { ...process, help: 'The other memory steps use this name. Give each process its own if you need several.' },
      {
        key: 'instance',
        label: 'If it runs several times',
        type: 'select',
        options: [
          { value: 'only', label: 'Fail' },
          { value: 'newest', label: 'Take the one started last' },
          { value: 'oldest', label: 'Take the one started first' }
        ]
      },
      output('pid', 'Store process ID in', 'number'),
      output('result', 'Store all details in', 'text', 'JSON with name, pid, bits (32 or 64) and base, the address where the program starts.')
    ],
    defaults: { app: '', process: 'main', instance: 'only', pid: '', result: '' },
    summary: (p) => `Select ${truncate(str(p, 'app', ''), 44) || '(no application)'}`,
    validate: (p) => required(p, { app: 'Choose an application.', process: 'Enter a process name.' })
  }),
  moduleAction(MEMORY, {
    type: 'memory.read',
    title: 'Read memory value',
    description: 'Read a value from the selected process and compare it with the last time.',
    icon: 'memory-read',
    params: [process, ...place, value, changed, ...values('What the last read of the same address and type gave. The first time it is the value itself.', isNumber)],
    defaults: { process: 'main', address: '', dataType: 'int32', length: 64, value: '', changed: '', previous: '', difference: '', result: '' },
    summary: (p) => `Read ${where(p)}`,
    validate: needPlace
  }),
  moduleAction(MEMORY, {
    type: 'memory.monitor',
    title: 'Start memory monitor',
    description: 'Watch a value in the background while the macro goes on. “Wait for memory change” gives the changes.',
    icon: 'memory-monitor',
    params: [
      monitor('Starting a monitor with the same name again replaces it, so start it before a loop and not inside.'),
      process,
      ...place,
      {
        key: 'when',
        label: 'Report when it',
        type: 'select',
        options: [
          { value: 'changes', label: 'Changes' },
          { value: 'increases', label: 'Increases (numbers)' },
          { value: 'decreases', label: 'Decreases (numbers)' }
        ]
      },
      { key: 'everyMs', label: 'Check every', type: 'number', min: 10, max: 60_000, step: 50, unit: 'ms', integer: true, help: 'A value that changes back in between is not noticed.' }
    ],
    defaults: { monitor: 'main', process: 'main', address: '', dataType: 'int32', length: 64, when: 'changes', everyMs: 100 },
    summary: (p) => `Monitor ${where(p)}`,
    validate: (p) =>
      required(p, { monitor: 'Enter a monitor name.' }) ?? needPlace(p) ?? (['increases', 'decreases'].includes(str(p, 'when', '')) && !isNumber(p) ? 'Only numbers can increase or decrease.' : null)
  }),
  moduleAction(MEMORY, {
    type: 'memory.wait',
    title: 'Wait for memory change',
    description: 'Take the next change that a memory monitor has noticed, or wait for one.',
    icon: 'memory-wait',
    params: [
      monitor(),
      { key: 'timeoutMs', label: 'Wait at most', type: 'number', min: 0, max: 86_400_000, step: 1000, unit: 'ms', integer: true, help: '0 waits without limit. Otherwise the step fails after this time, see “If it fails”.' },
      changed,
      output('value', 'Store value in', 'number', 'The new value. If the time is over, the present one.'),
      ...values('The value before this change.')
    ],
    defaults: { monitor: 'main', timeoutMs: 0, changed: '', value: '', previous: '', difference: '', result: '' },
    summary: (p) => `Wait for change on "${name(p)}"`,
    validate: (p) => required(p, { monitor: 'Enter a monitor name.' })
  }),
  moduleAction(MEMORY, {
    type: 'memory.stop',
    title: 'Stop memory monitor',
    description: 'End one memory monitor or all of them. They also end with the macro.',
    icon: 'memory-stop',
    params: [monitor('Leave it empty to stop all memory monitors.')],
    defaults: { monitor: '' },
    summary: (p) => (name(p) ? `Stop memory monitor "${name(p)}"` : 'Stop all memory monitors')
  })
];
