import type { ActionDefinition, PortDef } from '../types';
import { maskWebhooks } from '../util';

/**
 * Modular action registry.
 *
 * New actions are added by creating an ActionDefinition (see ./mouse.ts for
 * examples) and registering it in ./index.ts. The editor UI, the storage
 * layer and the execution engine are all driven by these definitions.
 */

const registry = new Map<string, ActionDefinition>();

export const IN_PORT: PortDef = { id: 'in', label: 'In' };
export const NEXT_PORT: PortDef = { id: 'out', label: 'Next', primary: true };

export function defineAction(def: ActionDefinition): ActionDefinition {
  return def;
}

export function registerAction(def: ActionDefinition): void {
  if (!def.type || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(def.type)) {
    throw new Error(`Invalid action type "${def.type}" — expected "category.name" in lower case.`);
  }
  if (registry.has(def.type)) {
    throw new Error(`Action type "${def.type}" is already registered.`);
  }
  // Cards and lists show the summary, so it must not reveal webhook addresses.
  registry.set(def.type, { ...def, summary: (params) => maskWebhooks(def.summary(params)) });
}

export function registerActions(defs: ActionDefinition[]): void {
  for (const def of defs) registerAction(def);
}

export function getAction(type: string): ActionDefinition | undefined {
  return registry.get(type);
}

export function listActions(): ActionDefinition[] {
  return [...registry.values()];
}

export function hasAction(type: string): boolean {
  return registry.has(type);
}

export function getCategories(): string[] {
  const cats: string[] = [];
  for (const def of registry.values()) {
    if (!cats.includes(def.category)) cats.push(def.category);
  }
  return cats;
}

/** Test helper: empties the registry (built-ins can be re-registered after). */
export function resetRegistry(): void {
  registry.clear();
}
