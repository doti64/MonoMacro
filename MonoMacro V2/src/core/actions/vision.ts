import type { ParamField, Params } from '../types';
import { num, str } from './helpers';
import { shortPath } from './files';
import { moduleAction, output, required } from './modules';
import { imageNames } from './screen';

const SIDE = 32_768;

const model: ParamField = { key: 'model', label: 'Model name', type: 'text', placeholder: 'main', help: 'Connects the steps that use the same model. A macro can have several.', maxLength: 100 };
const image: ParamField = { key: 'image', label: 'Image', type: 'images', max: 1 };
const path = (label: string): ParamField => ({ key: 'path', label, type: 'text', placeholder: 'C:\\Data\\coins.mmvision', help: 'Write the full path. The folder has to be allowed under Settings > File access.', maxLength: 2000 });

const isObject = (p: Params): boolean => p.what !== 'background';
/** Position and size, shown while `area` is "region". */
const part = (showIf: (p: Params) => boolean = () => true): ParamField[] =>
  (
    [
      ['x', 'Left', 0],
      ['y', 'Top', 0],
      ['width', 'Width', 1],
      ['height', 'Height', 1]
    ] as const
  ).map(([key, label, min]) => ({ key, label, type: 'number', min, max: SIDE, step: 10, unit: 'px', integer: true, help: key === 'x' ? 'Counted from the top left corner of the image, not of the screen.' : undefined, showIf: (p) => p.area === 'region' && showIf(p) }));

const name = (p: Params): string => str(p, 'model', '').trim();
const shownImage = (p: Params): string => imageNames(p, 'image')[0] ?? '(no image)';
const cut = (s: string, max: number): string => ([...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s);
const needModel = (p: Params): string | null => required(p, { model: 'Enter a model name.' });
const needImage = (p: Params): string | null => needModel(p) ?? (imageNames(p, 'image').some(Boolean) ? null : 'Choose an image.');
const needPath = (p: Params): string | null => required(p, { model: 'Enter a model name.', path: 'Enter a path.' });

/** One per line or a JSON list. */
function labels(p: Params): string[] {
  const source = str(p, 'labels', '');
  let list: string[] = source.split(/\r?\n/);
  try {
    const parsed: unknown = JSON.parse(source);
    if (Array.isArray(parsed) && parsed.every((l) => typeof l === 'string')) list = parsed as string[];
  } catch {
    // Plain lines
  }
  return list.map((l) => l.trim()).filter(Boolean);
}

export const visionActions = [
  moduleAction('Recognition', {
    type: 'vision.create',
    title: 'Create recognition model',
    description: 'Start an empty model that learns to find objects in images.',
    icon: 'vision-create',
    params: [
      model,
      {
        key: 'sizes',
        label: 'Object size',
        type: 'select',
        options: [
          { value: 'same', label: 'As in the training images' },
          { value: 'flexible', label: 'From half to double (slower)' }
        ]
      }
    ],
    defaults: { model: 'main', sizes: 'same' },
    summary: (p) => `Create model "${name(p)}"`,
    validate: needModel
  }),
  moduleAction('Recognition', {
    type: 'vision.add',
    title: 'Add training image',
    description: 'Show the model an object with its label, or a background without objects.',
    icon: 'vision-add',
    params: [
      model,
      image,
      {
        key: 'what',
        label: 'The image shows',
        type: 'select',
        options: [
          { value: 'object', label: 'An object' },
          { value: 'background', label: 'Only background' }
        ],
        help: 'Background images teach the model what not to find. Without them it makes many mistakes.'
      },
      { key: 'label', label: 'Label', type: 'text', placeholder: 'coin', help: 'Use the same label for all images of an object. A model can have many labels.', maxLength: 60, showIf: isObject },
      {
        key: 'area',
        label: 'Object position',
        type: 'select',
        options: [
          { value: 'full', label: 'Fills the whole image' },
          { value: 'region', label: 'Part of the image' }
        ],
        showIf: isObject
      },
      ...part(isObject),
      {
        key: 'surroundings',
        label: 'Everything else is background',
        type: 'checkbox',
        help: 'Leave this on if all objects in the image get a label. Add the same image again for each of them.',
        showIf: (p) => isObject(p) && p.area === 'region'
      }
    ],
    defaults: { model: 'main', image: [], what: 'object', label: '', area: 'full', x: 0, y: 0, width: 32, height: 32, surroundings: true },
    summary: (p) => (isObject(p) ? `Add ${shownImage(p)} to "${name(p)}" as ${shortPath(p, 'label')}` : `Add ${shownImage(p)} to "${name(p)}" as background`),
    validate: (p) => needImage(p) ?? (isObject(p) ? required(p, { label: 'Enter a label.' }) : null)
  }),
  moduleAction('Recognition', {
    type: 'vision.train',
    title: 'Train recognition model',
    description: 'Learn from all training images. The log shows the progress.',
    icon: 'vision-train',
    params: [model, output('result', 'Store report in', 'text', 'JSON with the share of objects found per label, and warnings about the training images.')],
    defaults: { model: 'main', result: '' },
    summary: (p) => `Train model "${name(p)}"`,
    validate: needModel
  }),
  moduleAction('Recognition', {
    type: 'vision.save',
    title: 'Save recognition model',
    description: 'Save a model to a file, so that later runs need no training. Creates the file and missing folders.',
    icon: 'vision-save',
    params: [
      model,
      path('Save as'),
      { key: 'withImages', label: 'Include training images', type: 'checkbox', help: 'Needed to train the model further later. Turn it off to share a model without your screenshots.' },
      { key: 'overwrite', label: 'Replace existing file', type: 'checkbox', help: 'Needs full access to the folder.' }
    ],
    defaults: { model: 'main', path: '', withImages: true, overwrite: false },
    summary: (p) => `Save model "${name(p)}" → ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Recognition', {
    type: 'vision.load',
    title: 'Open recognition model',
    description: 'Load a saved model. Replaces an open model with the same name.',
    icon: 'vision-load',
    params: [model, path('Path')],
    defaults: { model: 'main', path: '' },
    summary: (p) => `Open model "${name(p)}" from ${shortPath(p, 'path')}`,
    validate: needPath
  }),
  moduleAction('Recognition', {
    type: 'vision.detect',
    title: 'Recognize objects',
    description: 'Find trained objects in a screenshot or another image.',
    icon: 'vision-detect',
    params: [
      model,
      image,
      {
        key: 'area',
        label: 'Search in',
        type: 'select',
        options: [
          { value: 'full', label: 'The whole image' },
          { value: 'region', label: 'Part of the image (faster)' }
        ]
      },
      ...part(),
      { key: 'labels', label: 'Only these labels', type: 'textarea', placeholder: 'coin', help: 'One per line. Leave empty for all.', maxLength: 10_000 },
      { key: 'confidence', label: 'Lowest confidence', type: 'number', min: 0, max: 100, step: 5, unit: '%', integer: true, help: 'Raise it if the model finds things that are not there. Lower it if it misses objects.' },
      { key: 'limit', label: 'Most results', type: 'number', min: 1, max: 1000, step: 1, integer: true },
      { key: 'offsetX', label: 'Add to X', type: 'number', min: -100_000, max: 100_000, step: 10, unit: 'px', integer: true, help: 'If the image is a captured region, enter its left and top here. Then the results fit the mouse steps.' },
      { key: 'offsetY', label: 'Add to Y', type: 'number', min: -100_000, max: 100_000, step: 10, unit: 'px', integer: true },
      output('result', 'Store results in', 'text', 'JSON list, best first. Read it with json(found, "[0].label"). Each entry has label, confidence, x, y, width, height, centerX and centerY.'),
      output('count', 'Store number in', 'number', '0 if nothing was found.'),
      output('best', 'Store best label in', 'text', 'Empty if nothing was found.'),
      output('bestConfidence', 'Store its confidence in', 'number', '0 to 1.'),
      output('bestX', 'Store its center X in', 'number', '0 if nothing was found, so check the number first.'),
      output('bestY', 'Store its center Y in', 'number')
    ],
    defaults: {
      model: 'main', image: [], area: 'full', x: 0, y: 0, width: 800, height: 600, labels: '', confidence: 80, limit: 100,
      offsetX: 0, offsetY: 0, result: '', count: '', best: '', bestConfidence: '', bestX: '', bestY: ''
    },
    summary: (p) => `Find ${cut(labels(p).join(', '), 40) || 'objects'} in ${shownImage(p)} with "${name(p)}"`,
    validate: needImage
  }),
  moduleAction('Recognition', {
    type: 'vision.info',
    title: 'Get model details',
    description: 'Labels, number of images and training report of a model.',
    icon: 'vision-info',
    params: [model, output('result', 'Store details in', 'text', 'JSON with trained, revision, labels, needsTraining, images and report.')],
    defaults: { model: 'main', result: '' },
    summary: (p) => `Details of model "${name(p)}"`,
    validate: needModel
  }),
  moduleAction('Recognition', {
    type: 'vision.close',
    title: 'Close recognition model',
    description: 'Free the memory of a model. This also happens when the run ends.',
    icon: 'vision-close',
    params: [model],
    defaults: { model: 'main' },
    summary: (p) => `Close model "${name(p)}"`,
    validate: needModel
  })
];
