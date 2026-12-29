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
import { discordActions } from './discord';
import { fileActions } from './files';
import { flowActions } from './flow';
import { keyboardActions } from './keyboard';
import { mouseActions } from './mouse';
import { networkActions } from './network';
import { registerActions } from './registry';
import { screenActions } from './screen';
import { scriptActions } from './script';
import { systemActions } from './system';
import { timingActions } from './timing';
import { visionActions } from './vision';

export const BUILTIN_ACTIONS = [...mouseActions, ...keyboardActions, ...timingActions, ...flowActions, ...scriptActions, ...systemActions, ...fileActions, ...networkActions, ...screenActions, ...discordActions, ...visionActions];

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
export { timingActions } from './timing';
export { fileActions } from './files';
export { networkActions } from './network';
export { screenActions } from './screen';
export { discordActions } from './discord';
export { visionActions } from './vision';
export { flowActions } from './flow';
export { scriptActions } from './script';
export { systemActions } from './system';
