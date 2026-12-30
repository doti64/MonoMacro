/**
 * Built-in action modules.
 *
 * To add a new action:
 *   1. Create a new file in this folder and define an ActionDefinition
 *      (see mouse.ts / keyboard.ts for examples).
 *   2. Add its definition(s) to the `BUILTIN_ACTIONS` array below.
 *
 * The library, inspector, node canvas, storage validation and engine all pick
 * up the new action automatically. Its execution is defined in Rust, see
 * crates/core/src/actions.rs and modules.rs.
 */
import { colorActions } from './color';
import { discordActions } from './discord';
import { fileActions } from './files';
import { flowActions } from './flow';
import { keyboardActions } from './keyboard';
import { memoryActions } from './memory';
import { mouseActions } from './mouse';
import { networkActions } from './network';
import { registerActions } from './registry';
import { screenActions } from './screen';
import { scriptActions } from './script';
import { systemActions } from './system';
import { taskActions } from './tasks';
import { timingActions } from './timing';
import { visionActions } from './vision';

export const BUILTIN_ACTIONS = [...mouseActions, ...keyboardActions, ...timingActions, ...flowActions, ...scriptActions, ...taskActions, ...systemActions, ...fileActions, ...networkActions, ...screenActions, ...colorActions, ...discordActions, ...visionActions, ...memoryActions];

let registered = false;

/** Registers the built-in actions (idempotent). */
export function registerBuiltinActions(): void {
  if (registered) return;
  registered = true;
  registerActions(BUILTIN_ACTIONS);
}

export * from './registry';
export type { ActionDefinition, PortDef, ActionRole, ParamField } from '../types';
export { mouseActions } from './mouse';
export { keyboardActions } from './keyboard';
export { taskActions } from './tasks';
export { timingActions } from './timing';
export { fileActions } from './files';
export { networkActions } from './network';
export { screenActions } from './screen';
export { colorActions } from './color';
export { discordActions } from './discord';
export { visionActions } from './vision';
export { memoryActions, MEMORY } from './memory';
export { flowActions } from './flow';
export { scriptActions } from './script';
export { systemActions } from './system';
