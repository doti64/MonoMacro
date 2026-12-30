/**
 * MonoMacro core data model.
 *
 * This module is pure TypeScript (no DOM APIs). The Rust side has its own
 * copy of the macro model in crates/core/src/model.rs; keep both in step.
 */

export const FILE_FORMAT = 'monomacro' as const;
/** Newest format this version reads. Version 1 is still written for macros that need nothing newer. */
export const FILE_VERSION = 2 as const;
export const FILE_EXTENSION = '.mmacro';
export const APP_NAME = 'MonoMacro';
export const APP_VERSION = '1.0.0';

export type Params = Record<string, unknown>;

export interface Vec2 {
  x: number;
  y: number;
}

/* -------------------------------------------------------------------------- */
/* Action definitions (registry)                                              */
/* -------------------------------------------------------------------------- */

export interface PortDef {
  id: string;
  label: string;
  /** Nested output: its downstream chain is rendered inside the block in Simple mode. */
  nested?: boolean;
  /** Primary continuation port (the "next step at the same level" port). */
  primary?: boolean;
  /** Optional short hint shown in the inspector / node. */
  hint?: string;
}

export type ParamField = { key: string; label: string; help?: string; showIf?: (params: Params) => boolean } & (
  | { type: 'number'; min?: number; max?: number; step?: number; unit?: string; integer?: boolean }
  | { type: 'text'; placeholder?: string; maxLength?: number }
  | { type: 'textarea'; placeholder?: string; rows?: number; maxLength?: number }
  | { type: 'select'; options: { value: string; label: string }[] }
  | { type: 'checkbox' }
  | { type: 'key'; placeholder?: string }
  | { type: 'color' }
  | { type: 'condition' }
  /** Name of a variable in scope. */
  | { type: 'variable' }
  /** Variable that receives a result; may be empty. New ones get `valueType`, or what `valueTypeOf` says if it depends on other fields. */
  | { type: 'output'; valueType: ValueType; valueTypeOf?: (params: Params) => ValueType }
  /** Names of image variables, at most `max`. */
  | { type: 'images'; max: number }
  /** File name of an application that is approved for memory access. */
  | { type: 'app' }
  /** Id of a Discord webhook in the settings. */
  | { type: 'webhook' }
  /** Expression source, see expressions.ts. */
  | { type: 'expression'; placeholder?: string }
  /** Name of a task; empty means all. */
  | { type: 'task' }
  /** Id of a macro asset. */
  | { type: 'asset' }
);

export type ActionRole = 'action' | 'if' | 'loop' | 'break' | 'continue' | 'stop' | 'call' | 'return';

export interface ActionDefinition {
  /** Unique type id, e.g. `mouse.click`. */
  type: string;
  title: string;
  category: string;
  description: string;
  /** Icon key, see utils/icons.tsx. */
  icon: string;
  role: ActionRole;
  /** Not offered on its own in the library (e.g. calls, which are listed per script). */
  hidden?: boolean;
  inputs: PortDef[];
  outputs: PortDef[];
  params: ParamField[];
  defaults(): Params;
  /** One-line human readable summary used on cards and nodes. */
  summary(params: Params): string;
  /** Returns an error message or null when the parameters are valid. */
  validate?(params: Params): string | null;
  /** Estimated duration in milliseconds (used for macro time estimates). */
  estimateMs?(params: Params): number;
}

export interface Condition {
  type: 'pixel' | 'chance' | 'expr';
  x?: number;
  y?: number;
  color?: string;
  tolerance?: number;
  chance?: number;
  expression?: string;
}

export type MouseButton = 'left' | 'right' | 'middle';

export type LogLevel = 'info' | 'action' | 'input' | 'warn' | 'error' | 'success';

/* -------------------------------------------------------------------------- */
/* Persisted macro model                                                      */
/* -------------------------------------------------------------------------- */

export interface ActionInstance {
  id: string;
  type: string;
  params: Params;
  /** Parameters computed at runtime: parameter key → expression. */
  bindings?: Record<string, string>;
  enabled: boolean;
  /** Optional custom label overriding the definition title. */
  label?: string;
  /** Optional note attached to the step. */
  note?: string;
  /** Pre-order timeline index (kept in sync with the flow structure). */
  order: number;
  /** Position (top-left, world coordinates) in the Advanced node canvas. */
  pos: Vec2;
  /** Collapsed state in the Advanced canvas. */
  collapsed?: boolean;
  /** Visual group membership. */
  groupId?: string | null;
}

export interface Connection {
  id: string;
  from: string;
  fromPort: string;
  to: string;
}

export interface MacroGroup {
  id: string;
  title: string;
  color: string;
  collapsedSimple?: boolean;
  collapsedAdvanced?: boolean;
}

export interface MacroSettings {
  /** Whole-macro repeat count. 1 = run once, 0 = repeat until stopped. */
  repeat: number;
  /** Delay between whole-macro repeats (ms). */
  repeatDelayMs: number;
}

export interface AdvancedView {
  panX: number;
  panY: number;
  zoom: number;
}

export interface MacroStats {
  runs: number;
  lastRunAt: string | null;
  lastRunStatus: 'success' | 'error' | 'stopped' | null;
}

/* ---- Scripts, custom operations, variables and assets ---- */

export type Value = number | string | boolean;
export type ValueType = 'number' | 'text' | 'boolean' | 'image';

export interface VariableDef {
  id: string;
  name: string;
  type: ValueType;
  /** Initial value (default value for inputs). */
  value: Value;
}

/** The steps of a script. The macro itself holds the body of its main script. */
export interface ScriptBody {
  actions: ActionInstance[];
  connections: Connection[];
  groups: MacroGroup[];
  view: {
    advanced: AdvancedView;
  };
}

export interface ScriptInfo {
  id: string;
  name: string;
  description: string;
  /** Values passed in by the caller. */
  inputs: VariableDef[];
  /** Values handed back to the caller. */
  outputs: VariableDef[];
  /** Local variables, created anew for every call. */
  variables: VariableDef[];
}

/** An additional script or a custom operation. */
export interface MacroScript extends ScriptInfo, ScriptBody {
  /** For custom operations: the script that defines them. Without one it is the main script. */
  owner?: string;
  /** Other tasks cannot use mouse and keyboard while this runs. */
  keepInput?: true;
}

export interface MacroAsset {
  id: string;
  name: string;
  mime: string;
  /** Size in bytes. */
  size: number;
  /** Content, base64 encoded. */
  data: string;
}

export interface Macro extends ScriptBody {
  id: string;
  name: string;
  description: string;
  /** Icon key from `MACRO_ICONS`. */
  icon: string;
  /** Icon tint (hex). */
  iconColor: string;
  tags: string[];
  folderId: string | null;
  favorite: boolean;
  createdAt: string;
  updatedAt: string;
  settings: MacroSettings;
  /** Identity and variables of the main script, the entry point. Its steps are the macro's own `actions`. */
  entry: ScriptInfo;
  scripts: MacroScript[];
  operations: MacroScript[];
  /** Shared variables, visible in every script. */
  variables: VariableDef[];
  assets: MacroAsset[];
  stats: MacroStats;
}

export interface Folder {
  id: string;
  name: string;
  createdAt: string;
}

/* -------------------------------------------------------------------------- */
/* File envelope                                                              */
/* -------------------------------------------------------------------------- */

export interface MacroFileEnvelope {
  format: typeof FILE_FORMAT;
  version: number;
  app: string;
  exportedAt: string;
  macro: Macro;
}
