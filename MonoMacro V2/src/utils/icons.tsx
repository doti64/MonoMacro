/** Maps core icon keys to lucide-react components and defines layer colour accents. */
import type { ComponentType, CSSProperties } from 'react';
import {
  Activity,
  AppWindow,
  MemoryStick,
  Palette,
  Percent,
  Pipette,
  CircleX,
  FolderOpen,
  GraduationCap,
  ImagePlus,
  Info,
  Save,
  ScanEye,
  ScanSearch,
  Camera,
  ImageDown,
  ImageUp,
  MessagesSquare,
  Scaling,
  Download,
  FileCheck,
  FilePenLine,
  FileSearch,
  FileSymlink,
  FileText,
  Files,
  FolderPlus,
  FolderSync,
  FolderTree,
  Globe,
  Inbox,
  Plug,
  Send,
  Trash2,
  Unplug,
  Upload,
  ArrowDownToLine,
  ArrowUpToLine,
  Blocks,
  Bot,
  ClipboardCopy,
  Compass,
  CornerDownRight,
  CornerUpLeft,
  Cpu,
  Crosshair,
  Crown,
  Dices,
  ExternalLink,
  FileCode,
  FileImage,
  Flame,
  Gamepad2,
  Gem,
  Ghost,
  GitBranch,
  Hand,
  HeartPulse,
  KeyRound,
  Keyboard,
  Layers,
  MessageSquareText,
  Move,
  MoveDiagonal2,
  MoveVertical,
  OctagonX,
  Repeat,
  Rocket,
  ScrollText,
  Shield,
  SkipForward,
  Skull,
  SquareTerminal,
  Swords,
  Target,
  Timer,
  Trophy,
  Type,
  Variable,
  WandSparkles,
  Zap,
  CircleHelp,
  Mouse,
  MousePointer2,
  MousePointerClick,
  type LucideProps,
  Hourglass,
  CircleStop,
  CirclePause,
  CirclePlay
} from 'lucide-react';
import type { ActionDefinition, ActionRole } from '@core/actions';

type IconComponent = ComponentType<LucideProps>;

const ACTION_ICONS: Record<string, IconComponent> = {
  move: Move,
  'move-rel': MoveDiagonal2,
  'mouse-click': MousePointerClick,
  'mouse-down': Mouse,
  'mouse-up': MousePointer2,
  scroll: MoveVertical,
  drag: Hand,
  'key-press': Keyboard,
  'key-down': ArrowDownToLine,
  'key-up': ArrowUpToLine,
  type: Type,
  timer: Timer,
  if: GitBranch,
  loop: Repeat,
  break: CornerDownRight,
  continue: SkipForward,
  stop: OctagonX,
  note: MessageSquareText,
  log: ScrollText,
  open: ExternalLink,
  clipboard: ClipboardCopy,
  script: FileCode,
  custom: Blocks,
  return: CornerUpLeft,
  variable: Variable,
  asset: FileImage,
  'task-wait': Hourglass,
  'task-stop': CircleStop,
  'task-pause': CirclePause,
  'task-resume': CirclePlay,
  'file-read': FileText,
  'file-write': FilePenLine,
  'file-copy': Files,
  'file-move': FileSymlink,
  'file-delete': Trash2,
  'folder-new': FolderPlus,
  'file-check': FileCheck,
  'folder-list': FolderTree,
  'file-info': FileSearch,
  'folder-watch': FolderSync,
  http: Globe,
  download: Download,
  upload: Upload,
  'socket-open': Plug,
  'socket-send': Send,
  'socket-receive': Inbox,
  'socket-close': Unplug,
  capture: Camera,
  'image-resize': Scaling,
  'image-save': ImageDown,
  'image-load': ImageUp,
  'color-find': Palette,
  'color-wait': Hourglass,
  'color-measure': Percent,
  'color-get': Pipette,
  discord: MessagesSquare,
  'vision-create': ScanEye,
  'vision-add': ImagePlus,
  'vision-train': GraduationCap,
  'vision-save': Save,
  'vision-load': FolderOpen,
  'vision-detect': ScanSearch,
  'vision-info': Info,
  'vision-close': CircleX,
  'memory-select': AppWindow,
  'memory-read': MemoryStick,
  'memory-monitor': Activity,
  'memory-wait': Hourglass,
  'memory-stop': CircleStop,
  unknown: CircleHelp
};

const MACRO_ICONS: Record<string, IconComponent> = {
  terminal: SquareTerminal,
  crosshair: Crosshair,
  target: Target,
  swords: Swords,
  gamepad: Gamepad2,
  zap: Zap,
  bot: Bot,
  repeat: Repeat,
  timer: Timer,
  flame: Flame,
  shield: Shield,
  trophy: Trophy,
  skull: Skull,
  gem: Gem,
  rocket: Rocket,
  ghost: Ghost,
  'heart-pulse': HeartPulse,
  cpu: Cpu,
  layers: Layers,
  activity: Activity,
  compass: Compass,
  wand: WandSparkles,
  dice: Dices,
  crown: Crown
};

const CATEGORY_COLORS: Record<string, string> = {
  Mouse: '#5aa9ff',
  Keyboard: '#b78cff',
  Timing: '#f2b34c',
  'Control Flow': '#3fd68f',
  Tasks: '#ff9f6b',
  Variables: '#f28fb5',
  Scripts: '#8fa8ff',
  Custom: '#e0b04c',
  System: '#4fd1c5',
  Files: '#d9a066',
  Network: '#6cc4ee',
  Screen: '#7fd17a',
  Color: '#f27d9d',
  Discord: '#8b93f8',
  Recognition: '#e58fd0',
  Memory: '#9ccc65',
  Unknown: '#ff7a6b'
};

const ROLE_COLORS: Record<ActionRole, string> = {
  action: '#5aa9ff',
  if: '#58a6ff',
  loop: '#c084fc',
  break: '#ff7a6b',
  continue: '#ff7a6b',
  stop: '#ff7a6b',
  call: '#8fa8ff',
  return: '#8fa8ff'
};

export function actionColor(def: Pick<ActionDefinition, 'role' | 'category'>): string {
  if (def.role !== 'action' && def.role !== 'call') return ROLE_COLORS[def.role];
  return CATEGORY_COLORS[def.category] ?? '#9aa7b8';
}

export function roleColor(role: ActionRole): string {
  return ROLE_COLORS[role];
}

export function portColor(portId: string): string {
  if (portId === 'true') return '#3fd68f';
  if (portId === 'false') return '#ff7a6b';
  if (portId === 'body') return '#c084fc';
  return 'var(--accent)';
}

export function ActionGlyph({ icon, size = 16, color, style, ...rest }: { icon: string; size?: number; color?: string } & LucideProps) {
  const Component = ACTION_ICONS[icon] ?? CircleHelp;
  const s: CSSProperties = { color, flexShrink: 0, ...style };
  return <Component size={size} strokeWidth={1.8} style={s} {...rest} />;
}

export function MacroGlyph({ icon, size = 18, color, style, ...rest }: { icon: string; size?: number; color?: string } & LucideProps) {
  const Component = MACRO_ICONS[icon] ?? SquareTerminal;
  const s: CSSProperties = { color, flexShrink: 0, ...style };
  return <Component size={size} strokeWidth={1.8} style={s} {...rest} />;
}

export const CATEGORY_ORDER = ['Mouse', 'Keyboard', 'Timing', 'Control Flow', 'Tasks', 'Variables', 'Scripts', 'Custom', 'System', 'Files', 'Network', 'Screen', 'Color', 'Discord', 'Recognition', 'Memory'];

export function categoryColor(category: string): string {
  return CATEGORY_COLORS[category] ?? '#9aa7b8';
}
