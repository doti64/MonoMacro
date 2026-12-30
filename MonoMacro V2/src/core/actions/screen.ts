import type { CapturedArea } from '@shared/api';
import type { ActionInstance, ParamField, Params } from '../types';
import { num, str } from './helpers';
import { moduleAction, output, required } from './modules';
import { shortPath } from './files';

/** Largest image, see crates/core/src/picture.rs. */
const MAX_PIXELS = 64 * 1024 * 1024;
const SIDE = 32_768;
const IMAGE_FORMATS = ['png', 'jpeg', 'webp', 'bmp'];

const whole = (p: Params, key: string): number => Math.round(num(p, key, 0));
const pixels = (key: string, label: string, min: number, showIf: (p: Params) => boolean): ParamField => ({ key, label, type: 'number', min, max: SIDE, step: 10, unit: 'px', integer: true, showIf });
const position = (key: string, label: string, help?: string): ParamField => ({ key, label, type: 'number', min: -100_000, max: 100_000, step: 10, unit: 'px', integer: true, help, showIf: (p) => p.area === 'region' });
/** Choice between all monitors, one of them or a region, in the coordinates of the mouse steps. */
export const areaFields = (label: string): ParamField[] => [
  {
    key: 'area',
    label,
    type: 'select',
    options: [
      { value: 'full', label: 'All monitors' },
      { value: 'monitor', label: 'One monitor' },
      { value: 'region', label: 'Region' }
    ]
  },
  { key: 'monitor', label: 'Monitor', type: 'number', min: 1, max: 64, step: 1, integer: true, help: '1 is the main monitor. The others follow from left to right.', showIf: (p) => p.area === 'monitor' },
  position('x', 'Left', 'The same coordinates as in mouse steps. Monitors to the left of the main one are negative.'),
  position('y', 'Top'),
  pixels('width', 'Width', 0, (p) => p.area === 'region'),
  pixels('height', 'Height', 0, (p) => p.area === 'region')
];
export const AREA_DEFAULTS = { area: 'full', monitor: 1, x: 0, y: 0, width: 800, height: 600 };
export const needRegion = (p: Params): string | null => (p.area === 'region' && (whole(p, 'width') < 1 || whole(p, 'height') < 1) ? 'The region needs a width and a height.' : null);

const image: ParamField = { key: 'image', label: 'Image', type: 'images', max: 1 };
const result: ParamField = output('result', 'Store image in', 'image', 'An image variable. It keeps the image until another one is stored in it or the script ends.');
export const quality = (key: string, help: string, showIf: (p: Params) => boolean): ParamField => ({ key: 'quality', label: 'Quality', type: 'number', min: 1, max: 100, step: 5, unit: '%', integer: true, help, showIf: (p) => showIf(p) && p[key] !== 'png' && p[key] !== 'webp' && p[key] !== 'bmp' });

export const imageNames = (p: Params, key: string): string[] => (Array.isArray(p[key]) ? (p[key] as unknown[]).filter((n): n is string => typeof n === 'string') : []);
const shown = (p: Params): string => imageNames(p, 'image')[0] ?? '(no image)';
const needImage = (p: Params): string | null => (imageNames(p, 'image').some(Boolean) ? null : 'Choose an image.');

function saveProblem(p: Params): string | null {
  const problem = needImage(p) ?? required(p, { path: 'Enter a path.' });
  if (problem) return problem;
  const ending = /\.([^.\\/]*)$/.exec(str(p, 'path', '').trim())?.[1].toLowerCase() ?? '';
  const format = p.format === 'auto' ? (ending === 'jpg' ? 'jpeg' : ending) : String(p.format);
  return IMAGE_FORMATS.includes(format) ? null : 'Choose a format, or end the name with .png, .jpg, .webp or .bmp.';
}

const BOX = ['x', 'y', 'width', 'height'];

/**
 * What a box drawn on the screen means for a step with a region: `null` for screen
 * coordinates, the captured area if it is a part of that image, or undefined if
 * nobody can tell where on the screen the image comes from.
 */
export function boxOrigin(action: ActionInstance, steps: ActionInstance[]): CapturedArea | null | undefined {
  if (action.params.area !== 'region' || action.bindings?.area !== undefined) return undefined;
  if (action.type === 'screen.capture' || action.type.startsWith('color.')) return null;
  if (action.type !== 'vision.add' && action.type !== 'vision.detect') return undefined;
  const name = imageNames(action.params, 'image')[0];
  const sources = steps.filter((s) => name && Object.values(s.params).includes(name));
  const [source] = sources;
  if (sources.length !== 1 || source.type !== 'screen.capture' || source.params.result !== name) return undefined;
  if (['area', 'monitor', ...BOX].some((key) => source.bindings?.[key] !== undefined)) return undefined;
  const p = source.params;
  if (p.area === 'monitor') return { area: 'monitor', monitor: whole(p, 'monitor') };
  if (p.area === 'region') return { area: 'region', x: whole(p, 'x'), y: whole(p, 'y'), width: whole(p, 'width'), height: whole(p, 'height') };
  return { area: 'full' };
}

/** Whether `x` and `y` of a step are a single point on the screen. */
export const isPoint = (type: string): boolean => type === 'mouse.move' || type === 'mouse.click' || type === 'color.get';

export const screenActions = [
  moduleAction('Screen', {
    type: 'screen.capture',
    title: 'Capture screen',
    description: 'Take a picture of the screen, one monitor or a region for other steps.',
    icon: 'capture',
    params: [
      ...areaFields('Area'),
      result
    ],
    defaults: { ...AREA_DEFAULTS, result: '' },
    summary: (p) =>
      p.area === 'monitor'
        ? `Capture monitor ${whole(p, 'monitor')}`
        : p.area === 'region'
          ? `Capture ${whole(p, 'width')} × ${whole(p, 'height')} at (${whole(p, 'x')}, ${whole(p, 'y')})`
          : 'Capture all monitors',
    validate: needRegion
  }),
  moduleAction('Screen', {
    type: 'image.resize',
    title: 'Resize image',
    description: 'Make a smaller or larger copy of an image.',
    icon: 'image-resize',
    params: [
      image,
      {
        key: 'mode',
        label: 'Size',
        type: 'select',
        options: [
          { value: 'fit', label: 'Shrink to fit, keep proportions' },
          { value: 'exact', label: 'Exact size' },
          { value: 'percent', label: 'Percent' }
        ]
      },
      pixels('width', 'Width', 1, (p) => p.mode !== 'percent'),
      pixels('height', 'Height', 1, (p) => p.mode !== 'percent'),
      { key: 'percent', label: 'Percent', type: 'number', min: 1, max: 1000, step: 10, unit: '%', integer: true, showIf: (p) => p.mode === 'percent' },
      { ...result, help: 'May be the same variable as the original.' } as ParamField
    ],
    defaults: { image: [], mode: 'fit', width: 1280, height: 720, percent: 50, result: '' },
    summary: (p) =>
      p.mode === 'percent' ? `Resize ${shown(p)} to ${whole(p, 'percent')}%` : p.mode === 'exact' ? `Resize ${shown(p)} to ${whole(p, 'width')} × ${whole(p, 'height')}` : `Fit ${shown(p)} into ${whole(p, 'width')} × ${whole(p, 'height')}`,
    validate: (p) => needImage(p) ?? (p.mode === 'exact' && whole(p, 'width') * whole(p, 'height') > MAX_PIXELS ? 'This size is too large.' : null)
  }),
  moduleAction('Screen', {
    type: 'image.save',
    title: 'Save image',
    description: 'Save an image as a PNG, JPEG, WebP or BMP file.',
    icon: 'image-save',
    params: [
      image,
      { key: 'path', label: 'Save as', type: 'text', placeholder: 'C:\\Data\\screen.png', help: 'Write the full path. The folder has to be allowed under Settings > File access.', maxLength: 2000 },
      {
        key: 'format',
        label: 'Format',
        type: 'select',
        options: [
          { value: 'auto', label: 'From the file name' },
          { value: 'png', label: 'PNG (exact)' },
          { value: 'jpeg', label: 'JPEG (small files)' },
          { value: 'webp', label: 'WebP (exact)' },
          { value: 'bmp', label: 'BMP (uncompressed)' }
        ]
      },
      quality('format', 'Only for JPEG.', () => true),
      { key: 'overwrite', label: 'Replace existing file', type: 'checkbox', help: 'Needs full access to the folder.' }
    ],
    defaults: { image: [], path: '', format: 'auto', quality: 85, overwrite: false },
    summary: (p) => `Save ${shown(p)} → ${shortPath(p, 'path')}`,
    validate: saveProblem
  }),
  moduleAction('Screen', {
    type: 'image.load',
    title: 'Open image',
    description: 'Load a PNG, JPEG, WebP or BMP file into an image variable.',
    icon: 'image-load',
    params: [{ key: 'path', label: 'Path', type: 'text', placeholder: 'C:\\Data\\picture.png', help: 'Write the full path. The folder has to be allowed under Settings > File access.', maxLength: 2000 }, result],
    defaults: { path: '', result: '' },
    summary: (p) => `Open image ${shortPath(p, 'path')}`,
    validate: (p) => required(p, { path: 'Enter a path.' })
  })
];
