/** Macro icon + colour catalog used by the icon picker and defaults. */

export interface MacroIconDef {
  id: string;
  label: string;
}

export const MACRO_ICONS: MacroIconDef[] = [
  { id: 'terminal', label: 'Terminal' },
  { id: 'crosshair', label: 'Crosshair' },
  { id: 'target', label: 'Target' },
  { id: 'swords', label: 'Swords' },
  { id: 'gamepad', label: 'Gamepad' },
  { id: 'zap', label: 'Zap' },
  { id: 'bot', label: 'Bot' },
  { id: 'repeat', label: 'Repeat' },
  { id: 'timer', label: 'Timer' },
  { id: 'flame', label: 'Flame' },
  { id: 'shield', label: 'Shield' },
  { id: 'trophy', label: 'Trophy' },
  { id: 'skull', label: 'Skull' },
  { id: 'gem', label: 'Gem' },
  { id: 'rocket', label: 'Rocket' },
  { id: 'ghost', label: 'Ghost' },
  { id: 'heart-pulse', label: 'Heartbeat' },
  { id: 'cpu', label: 'CPU' },
  { id: 'layers', label: 'Layers' },
  { id: 'activity', label: 'Activity' },
  { id: 'compass', label: 'Compass' },
  { id: 'wand', label: 'Wand' },
  { id: 'dice', label: 'Dice' },
  { id: 'crown', label: 'Crown' }
];

export const MACRO_COLORS = ['#2ee6a6', '#4f8cff', '#f2b34c', '#ff7a6b', '#c77dff', '#4fd1c5', '#ff9f43', '#c9d1d9'];

export const DEFAULT_MACRO_ICON = 'terminal';
export const DEFAULT_MACRO_COLOR = '#2ee6a6';

export function isValidMacroIcon(id: unknown): id is string {
  return typeof id === 'string' && MACRO_ICONS.some((i) => i.id === id);
}
