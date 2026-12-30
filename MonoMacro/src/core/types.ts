/**
 * MonoMacro core data model.
 *
 * This module is pure TypeScript (no DOM / Node / Electron APIs) and is shared
 * by the main process (storage, engine) and the renderer (editors, home).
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
  /** Expression source, see expressions.ts. */
  | { type: 'expression'; placeholder?: string }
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
  /** Icon key resolved by the renderer (see renderer icon map). */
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
  /** Runtime behaviour for regular actions (role === 'action'). */
  execute?(ctx: ActionContext, params: Params, instance: ActionInstance): Promise<void> | void;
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

/* -------------------------------------------------------------------------- */
/* Runtime contracts (provided by the host: main process or tests)            */
/* -------------------------------------------------------------------------- */

export type LogLevel = 'info' | 'action' | 'input' | 'warn' | 'error' | 'success';

export interface ActionContext {
  input: InputSink;
  screen: ScreenSource;
  system: SystemBridge;
  /** Abort-aware sleep. Rejects with AbortError when the run is stopped. */
  sleep(ms: number): Promise<void>;
  log(level: LogLevel, message: string): void;
  rng(): number;
  dryRun: boolean;
  instance: ActionInstance;
  params: Params;
  /** Evaluates an expression with the variables in scope. */
  evaluate(source: string): Value;
  /** Stores a value in a variable in scope and returns it converted to the variable's type. */
  setVariable(name: string, value: Value): Value;
  asset(id: string): MacroAsset | undefined;
}

export interface InputSink {
  /** 'windows', 'simulated' or a custom driver name. */
  readonly name: string;
  mouseMove(x: number, y: number): Promise<void>;
  mouseButton(button: MouseButton, down: boolean): Promise<void>;
  wheel(delta: number): Promise<void>;
  key(vk: number, down: boolean, extended: boolean): Promise<void>;
  typeText(text: string, intervalMs: number): Promise<void>;
  cursorPos(): Promise<Vec2>;
}

export interface ScreenSource {
  getPixel(x: number, y: number): Promise<{ r: number; g: number; b: number }>;
  size(): Promise<{ width: number; height: number }>;
}

export interface SystemBridge {
  open(target: string): Promise<void>;
  clipboardWrite(text: string): Promise<void>;
  clipboardImage(asset: MacroAsset): Promise<void>;
}

export interface EngineHost {
  input: InputSink;
  screen: ScreenSource;
  system: SystemBridge;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  rng(): number;
  signal: AbortSignal;
  /** Lets the host process other events during long stretches without waits. */
  yield?(): Promise<void>;
  emit(event: EngineEvent): void;
}

export type EngineEvent =
  | { type: 'node'; nodeId: string; phase: 'enter' | 'exit' }
  | { type: 'log'; level: LogLevel; message: string; nodeId?: string };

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
export type ValueType = 'number' | 'text' | 'boolean';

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
export interface MacroScript extends ScriptInfo, ScriptBody {}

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
