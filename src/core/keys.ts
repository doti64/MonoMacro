/**
 * Keyboard key table and combo parsing.
 *
 * Canonical key names are shared by the key-capture UI, the recorder
 * (VK code -> name) and the Windows input driver (name -> VK code).
 */

export interface KeyDef {
  name: string;
  vk: number;
  extended?: boolean;
  modifier?: boolean;
}

const NAMED: Array<[string, number, boolean?]> = [
  ['Backspace', 0x08],
  ['Tab', 0x09],
  ['Enter', 0x0d],
  ['Pause', 0x13],
  ['CapsLock', 0x14],
  ['Esc', 0x1b],
  ['Space', 0x20],
  ['PageUp', 0x21, true],
  ['PageDown', 0x22, true],
  ['End', 0x23, true],
  ['Home', 0x24, true],
  ['Left', 0x25, true],
  ['Up', 0x26, true],
  ['Right', 0x27, true],
  ['Down', 0x28, true],
  ['PrintScreen', 0x2c, true],
  ['Insert', 0x2d, true],
  ['Delete', 0x2e, true],
  ['Win', 0x5b, true],
  ['NumLock', 0x90, true],
  ['ScrollLock', 0x91],
  ['Shift', 0x10],
  ['Ctrl', 0x11],
  ['Alt', 0x12]
];

const EXTRA_NAMED: Array<[string, number, boolean?]> = [
  ['NumpadMultiply', 0x6a],
  ['NumpadAdd', 0x6b],
  ['NumpadSubtract', 0x6d],
  ['NumpadDecimal', 0x6e],
  ['NumpadDivide', 0x6f, true]
];

const ALIASES: Record<string, string> = {
  escape: 'Esc',
  esc: 'Esc',
  return: 'Enter',
  control: 'Ctrl',
  ctl: 'Ctrl',
  lctrl: 'Ctrl',
  rctrl: 'Ctrl',
  lshift: 'Shift',
  rshift: 'Shift',
  lalt: 'Alt',
  ralt: 'Alt',
  altgr: 'Alt',
  windows: 'Win',
  meta: 'Win',
  super: 'Win',
  cmd: 'Win',
  del: 'Delete',
  ins: 'Insert',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  uparrow: 'Up',
  downarrow: 'Down',
  leftarrow: 'Left',
  rightarrow: 'Right',
  pgup: 'PageUp',
  pgdn: 'PageDown',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  spacebar: 'Space',
  ' ': 'Space',
  print: 'PrintScreen',
  prtsc: 'PrintScreen',
  capslock: 'CapsLock',
  numlock: 'NumLock',
  scrolllock: 'ScrollLock',
  pausebreak: 'Pause'
};

export const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Win'];

function buildKeys(): KeyDef[] {
  const keys: KeyDef[] = [];
  for (let c = 65; c <= 90; c++) keys.push({ name: String.fromCharCode(c), vk: c });
  for (let c = 48; c <= 57; c++) keys.push({ name: String.fromCharCode(c), vk: c });
  for (let i = 1; i <= 24; i++) keys.push({ name: `F${i}`, vk: 0x6f + i });
  for (let i = 0; i <= 9; i++) keys.push({ name: `Numpad${i}`, vk: 0x60 + i });
  for (const [name, vk, extended] of [...NAMED, ...EXTRA_NAMED]) {
    keys.push({ name, vk, extended, modifier: name === 'Ctrl' || name === 'Shift' || name === 'Alt' || name === 'Win' });
  }
  return keys;
}

export const KEYS: readonly KeyDef[] = buildKeys();

const BY_NAME = new Map<string, KeyDef>(KEYS.map((k) => [k.name.toLowerCase(), k]));
const BY_VK = new Map<number, KeyDef>();
for (const k of KEYS) {
  // Prefer non-extended names for duplicate VKs (none expected, but be safe).
  if (!BY_VK.has(k.vk)) BY_VK.set(k.vk, k);
}

export function isModifierName(name: string): boolean {
  return MODIFIER_ORDER.includes(name);
}

/** Resolves a user supplied key name (aliases, case-insensitive) to a definition. */
export function lookupKey(input: string): KeyDef | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (ALIASES[lower]) return BY_NAME.get(ALIASES[lower].toLowerCase());
  if (BY_NAME.has(lower)) return BY_NAME.get(lower);
  if (lower.length === 1) return BY_NAME.get(lower);
  return undefined;
}

export const MODIFIER_VKS: Record<string, number> = { Ctrl: 0x11, Shift: 0x10, Alt: 0x12, Win: 0x5b };

export interface Combo {
  key: KeyDef;
  modifiers: KeyDef[];
  canonical: string;
}

/** Parses "Ctrl+Shift+A", "Space", "F5" etc. Returns null when invalid. */
export function parseCombo(input: string): Combo | null {
  if (typeof input !== 'string') return null;
  const parts = input
    .split('+')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const defs: KeyDef[] = [];
  for (const p of parts) {
    const def = lookupKey(p);
    if (!def) return null;
    if (!defs.some((d) => d.name === def.name)) defs.push(def);
  }
  const key = defs[defs.length - 1];
  const mods = defs.slice(0, -1).filter((d) => d.modifier);
  if (mods.length !== defs.length - 1) return null;
  const ordered = [...mods].sort((a, b) => MODIFIER_ORDER.indexOf(a.name) - MODIFIER_ORDER.indexOf(b.name));
  return { key, modifiers: ordered, canonical: [...ordered.map((m) => m.name), key.name].join('+') };
}

/** Returns the canonical representation or null when invalid. */
export function normalizeCombo(input: string): string | null {
  const c = parseCombo(input);
  return c ? c.canonical : null;
}

/**
 * Returns the press order for a combo: modifiers first (in canonical order),
 * then the main key. If the main key is itself a modifier it is included once.
 */
export function comboToSequence(combo: Combo): KeyDef[] {
  const seq: KeyDef[] = [...combo.modifiers];
  if (!seq.some((m) => m.name === combo.key.name)) seq.push(combo.key);
  return seq;
}

/** Maps a VK code (from a low level hook or event) to a canonical key name. */
export function vkToKeyName(vk: number, extended = false): string | null {
  // Normalise left/right modifier codes (0xA0..0xA5) to their generic names.
  let normalized = vk;
  if (vk >= 0xa0 && vk <= 0xa5) {
    if (vk === 0xa0 || vk === 0xa4) normalized = 0x10;
    else if (vk === 0xa1 || vk === 0xa5) normalized = 0x11;
    else if (vk === 0xa2 || vk === 0xa6) normalized = 0x12;
  }
  if (vk === 0x5c) normalized = 0x5b;
  const def = BY_VK.get(normalized);
  if (!def) return null;
  if (normalized === 0x0d && extended) return 'Enter';
  return def.name;
}

/** Canonicalises a raw VK code for press/release matching in the recorder. */
export function normalizeVk(vk: number): number {
  const name = vkToKeyName(vk);
  const def = name ? BY_NAME.get(name.toLowerCase()) : undefined;
  return def ? def.vk : vk;
}

/** Converts a DOM KeyboardEvent key value into a canonical key name. */
export function domKeyName(key: string): string | null {
  if (!key) return null;
  if (key === ' ') return 'Space';
  const map: Record<string, string> = {
    Escape: 'Esc',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Delete: 'Delete',
    Backspace: 'Backspace',
    Enter: 'Enter',
    Tab: 'Tab',
    Control: 'Ctrl',
    Shift: 'Shift',
    Alt: 'Alt',
    Meta: 'Win',
    CapsLock: 'CapsLock',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Pause: 'Pause',
    PrintScreen: 'PrintScreen'
  };
  if (map[key]) return map[key];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  if (key.length === 1) {
    const up = key.toUpperCase();
    if (/[A-Z0-9]/.test(up)) return up;
  }
  return null;
}

/** Builds a canonical combo string from a DOM keyboard event. */
export function comboFromDomEvent(e: {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}): string | null {
  const main = domKeyName(e.key);
  if (!main) return null;
  const mods: string[] = [];
  // A modifier key pressed on its own is captured as the main key.
  if (e.ctrlKey && main !== 'Ctrl') mods.push('Ctrl');
  if (e.shiftKey && main !== 'Shift') mods.push('Shift');
  if (e.altKey && main !== 'Alt') mods.push('Alt');
  if (e.metaKey && main !== 'Win') mods.push('Win');
  return [...MODIFIER_ORDER.filter((m) => mods.includes(m)), main].join('+');
}
