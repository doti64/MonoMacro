/** Creating macros. The steps of the templates are in crates/core/templates. */
import { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON } from './icons';
import { newId, nowIso } from './ids';
import { emptyBody, emptyProject } from './project';
import type { Macro } from './types';

export type TemplateId = 'empty' | 'autoclicker' | 'lootgrabber' | 'afk';

export const TEMPLATES: Array<{ id: TemplateId; title: string; description: string }> = [
  { id: 'empty', title: 'Empty macro', description: 'Start from scratch with an empty timeline.' },
  { id: 'autoclicker', title: 'Auto Clicker', description: 'Repeats a left click 10 times with a short randomized pause.' },
  { id: 'lootgrabber', title: 'Loot & Branch Demo', description: 'Pixel-conditioned loop, If/Else branch, keys and logging. Coordinates are placeholders.' },
  { id: 'afk', title: 'AFK Tapper', description: 'Loops forever, tapping Space every 2 seconds (±0.5 s) until stopped.' }
];

export interface NewMacroInput {
  name?: string;
  description?: string;
  icon?: string;
  iconColor?: string;
  tags?: string[];
  folderId?: string | null;
  favorite?: boolean;
  template?: TemplateId;
}

export function createEmptyMacro(input: NewMacroInput = {}): Macro {
  const now = nowIso();
  return {
    id: newId('m'),
    name: input.name?.trim() || 'Untitled macro',
    description: input.description ?? '',
    icon: input.icon ?? DEFAULT_MACRO_ICON,
    iconColor: input.iconColor ?? DEFAULT_MACRO_COLOR,
    tags: input.tags ?? [],
    folderId: input.folderId ?? null,
    favorite: input.favorite ?? false,
    createdAt: now,
    updatedAt: now,
    settings: { repeat: 1, repeatDelayMs: 0 },
    ...emptyProject(),
    ...emptyBody(),
    stats: { runs: 0, lastRunAt: null, lastRunStatus: null }
  };
}

export { DEFAULT_MACRO_COLOR, DEFAULT_MACRO_ICON };
