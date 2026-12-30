/** Steps that look for colors on the screen. Rust counterpart: crates/core/src/modules.rs. */
import { normalizeHexColor } from '../conditions';
import type { ParamField, Params } from '../types';
import { num } from './helpers';
import { moduleAction, output } from './modules';
import { AREA_DEFAULTS, areaFields, needRegion } from './screen';

const whole = (p: Params, key: string): number => Math.round(num(p, key, 0));

const color: ParamField[] = [
  { key: 'color', label: 'Color', type: 'color' },
  { key: 'tolerance', label: 'Tolerance', type: 'number', min: 0, max: 100, step: 5, unit: '%', integer: true, help: 'How far red, green and blue may each be off. 0 only accepts this exact color. Raise it for shading or see-through elements.' }
];
const smallest: ParamField = { key: 'smallest', label: 'Smallest spot', type: 'number', min: 1, max: 1_000_000, step: 10, unit: 'px', integer: true, help: 'Pixels that touch each other are one spot. Smaller ones are ignored, such as single pixels of a similar color.' };
const point = (help: string): ParamField[] => [output('pointX', 'Store X in', 'number', help), output('pointY', 'Store Y in', 'number')];

const shade = (p: Params): string => `${normalizeHexColor(p.color, '#ffffff').toUpperCase()} ±${whole(p, 'tolerance')}%`;
const place = (p: Params): string =>
  p.area === 'monitor' ? `on monitor ${whole(p, 'monitor')}` : p.area === 'region' ? `in ${whole(p, 'width')} × ${whole(p, 'height')} at (${whole(p, 'x')}, ${whole(p, 'y')})` : 'on all monitors';

const COLOR = { color: '#00ff00', tolerance: 10 };
const atPoint = (p: Params): boolean => p.at !== 'cursor';

export const colorActions = [
  moduleAction('Color', {
    type: 'color.find',
    title: 'Find color',
    description: 'Find a point on the screen that has a color, for example to click it.',
    icon: 'color-find',
    params: [
      ...color,
      ...areaFields('Search in'),
      {
        key: 'pick',
        label: 'If there are several spots',
        type: 'select',
        options: [
          { value: 'largest', label: 'Take the largest' },
          { value: 'nearest', label: 'Take the nearest to the mouse' },
          { value: 'top', label: 'Take the topmost' },
          { value: 'random', label: 'Take a random one' }
        ]
      },
      smallest,
      output('found', 'Store whether it was found in', 'boolean', 'true or false, for an If step.'),
      ...point('A point in the middle of the spot that has the color. 0 if nothing was found.'),
      output('count', 'Store number in', 'number', 'How many spots there are.'),
      output('result', 'Store all spots in', 'text', 'JSON list of up to 1000, best first. Read it with json(spots, "[0].x"). Each has x, y, pixels, left, top, width and height.')
    ],
    defaults: { ...COLOR, ...AREA_DEFAULTS, pick: 'largest', smallest: 20, found: '', pointX: '', pointY: '', count: '', result: '' },
    summary: (p) => `Find ${shade(p)} ${place(p)}`,
    validate: needRegion
  }),
  moduleAction('Color', {
    type: 'color.wait',
    title: 'Wait for color',
    description: 'Wait until a color appears on the screen or disappears from it.',
    icon: 'color-wait',
    params: [
      ...color,
      {
        key: 'until',
        label: 'Wait until it',
        type: 'select',
        options: [
          { value: 'appears', label: 'Appears' },
          { value: 'disappears', label: 'Disappears' }
        ]
      },
      ...areaFields('Search in'),
      smallest,
      { key: 'everyMs', label: 'Check every', type: 'number', min: 10, max: 60_000, step: 50, unit: 'ms', integer: true },
      { key: 'timeoutMs', label: 'Wait at most', type: 'number', min: 0, max: 86_400_000, step: 1000, unit: 'ms', integer: true, help: '0 waits without limit. Otherwise the step fails after this time, see “If it fails”.' },
      ...point('A point in the middle of the largest spot. 0 if there is none.')
    ],
    defaults: { ...COLOR, until: 'appears', ...AREA_DEFAULTS, smallest: 20, everyMs: 200, timeoutMs: 0, pointX: '', pointY: '' },
    summary: (p) => `Wait until ${shade(p)} ${p.until === 'disappears' ? 'disappears' : 'appears'} ${place(p)}`,
    validate: needRegion
  }),
  moduleAction('Color', {
    type: 'color.measure',
    title: 'Measure color',
    description: 'Get how much of an area has a color, for example how full a health bar is.',
    icon: 'color-measure',
    params: [...color, ...areaFields('Search in'), output('percent', 'Store percentage in', 'number', '0 to 100. Select only the bar itself, so that a full bar gives about 100.'), output('pixels', 'Store number of pixels in', 'number')],
    defaults: { ...COLOR, ...AREA_DEFAULTS, percent: '', pixels: '' },
    summary: (p) => `Measure ${shade(p)} ${place(p)}`,
    validate: needRegion
  }),
  moduleAction('Color', {
    type: 'color.get',
    title: 'Get pixel color',
    description: 'Read the color at a position on the screen.',
    icon: 'color-get',
    params: [
      {
        key: 'at',
        label: 'Position',
        type: 'select',
        options: [
          { value: 'point', label: 'Fixed position' },
          { value: 'cursor', label: 'Mouse cursor' }
        ]
      },
      { key: 'x', label: 'X position', type: 'number', min: -100_000, max: 100_000, unit: 'px', integer: true, showIf: atPoint },
      { key: 'y', label: 'Y position', type: 'number', min: -100_000, max: 100_000, unit: 'px', integer: true, showIf: atPoint },
      output('result', 'Store color in', 'text', 'Text such as #00ff00. Compare it with color_match(pixel, "#00ff00", 10), or use it as the color of another step with f(x).')
    ],
    defaults: { at: 'point', x: 0, y: 0, result: '' },
    summary: (p) => (p.at === 'cursor' ? 'Get color at the mouse cursor' : `Get color at (${whole(p, 'x')}, ${whole(p, 'y')})`)
  })
];
