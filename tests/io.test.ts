import { describe, expect, it } from 'vitest';
import { createEmptyMacro, createMacroFromTemplate } from '@core/factory';
import { getDef } from '@core/flow';
import { MacroFormatError, parseMacroFile, regenerateMacroId, sanitizeMacro, serializeMacroFile, safeFileName } from '@core/io';
import { addUnlinkedAction, appendToEntry, createAction } from '@core/ops';
import { validateMacro } from '@core/validate';

describe('file format', () => {
  it('round-trips every built-in template', () => {
    for (const template of ['empty', 'autoclicker', 'lootgrabber', 'afk'] as const) {
      const macro = createMacroFromTemplate(template, { name: `T ${template}` });
      const text = serializeMacroFile(macro);
      const parsed = JSON.parse(text);
      expect(parsed.format).toBe('monomacro');
      expect(parsed.version).toBe(1);
      const { macro: back, warnings } = parseMacroFile(text);
      expect(warnings).toEqual([]);
      expect(back.id).toBe(macro.id);
      expect(back.name).toBe(macro.name);
      expect(back.actions.map((a) => [a.id, a.type, a.order])).toEqual(macro.actions.map((a) => [a.id, a.type, a.order]));
      expect(back.connections).toEqual(macro.connections);
      expect(back.actions.map((a) => a.pos)).toEqual(macro.actions.map((a) => a.pos));
      if (template !== 'empty') expect(validateMacro(back).filter((i) => i.level === 'error')).toEqual([]);
    }
  });

  it('rejects invalid input with readable errors', () => {
    expect(() => parseMacroFile('not json')).toThrow(MacroFormatError);
    expect(() => parseMacroFile('{"format":"other","version":1}')).toThrow(/Unsupported file format/);
    expect(() => parseMacroFile('{"format":"monomacro","version":99,"macro":{}}')).toThrow(/version 99/);
    expect(() => parseMacroFile('{"format":"monomacro","version":1,"macro":{}}')).toThrow(/actions/);
  });

  it('sanitises missing fields, unknown actions, bad connections and duplicate ids', () => {
    const raw = {
      name: '  Raw macro  ',
      icon: 'not-an-icon',
      tags: ['#FPS', 'fps', ' Farm '],
      settings: { repeat: -5 },
      actions: [
        { id: 'dup', type: 'flow.wait', params: { ms: 250 } },
        { id: 'dup', type: 'key.press', params: { key: 'Bogus' }, enabled: false },
        { type: 'plugin.custom', params: { a: 1 } },
        { id: 'x', type: 'flow.loop' }
      ],
      connections: [
        { from: 'dup', fromPort: 'out', to: 'x' },
        { from: 'dup', fromPort: 'out', to: 'x' }, // duplicate output
        { from: 'dup', fromPort: 'nope', to: 'x' }, // invalid port
        { from: 'ghost', fromPort: 'out', to: 'x' }, // missing action
        { from: 'x', fromPort: 'done', to: 'dup' } // creates a cycle with dup->x
      ],
      groups: [{ id: 'g1', title: 'G', color: 'red' }, { id: 'unused', title: 'Unused' }]
    };
    const { macro, warnings } = sanitizeMacro(raw);
    expect(macro.name).toBe('Raw macro');
    expect(macro.icon).toBe('terminal');
    expect(macro.tags).toEqual(['fps', 'farm']);
    expect(macro.settings.repeat).toBe(0);
    expect(macro.actions).toHaveLength(4);
    expect(new Set(macro.actions.map((a) => a.id)).size).toBe(4);
    // Missing params get defaults merged in.
    expect(macro.actions.find((a) => a.type === 'flow.wait')!.params).toMatchObject({ ms: 250, jitterMs: 0 });
    expect(macro.actions.find((a) => a.type === 'flow.loop')!.params).toMatchObject({ mode: 'count', count: 3 });
    // The cycle connection was dropped by normalisation, only the valid edge remains.
    expect(macro.connections).toHaveLength(1);
    expect(macro.connections[0]).toMatchObject({ fromPort: 'out', to: 'x' });
    expect(macro.groups).toEqual([]); // no members → pruned
    expect(warnings.some((w) => /not installed/.test(w))).toBe(true);
    expect(warnings.some((w) => /connection/.test(w))).toBe(true);
  });

  it('regenerates macro ids for conflicting imports and builds safe file names', () => {
    const macro = createMacroFromTemplate('autoclicker', { name: 'Clicker' });
    const copy = regenerateMacroId(macro);
    expect(copy.id).not.toBe(macro.id);
    expect(copy.actions.map((a) => a.id)).toEqual(macro.actions.map((a) => a.id));
    expect(safeFileName('My: Macro / "test"?')).toBe('My Macro test');
    expect(safeFileName('   ')).toBe('macro');
  });
});

describe('templates', () => {
  it('builds valid, well-formed templates', () => {
    const clicker = createMacroFromTemplate('autoclicker', { name: 'Clicker' });
    expect(clicker.actions).toHaveLength(3);
    expect(clicker.actions.map((a) => a.type)).toEqual(['flow.loop', 'mouse.click', 'flow.wait']);
    expect(validateMacro(clicker).filter((i) => i.level === 'error')).toEqual([]);

    const loot = createMacroFromTemplate('lootgrabber', { name: 'Loot' });
    expect(loot.actions.map((a) => a.type)).toEqual(['flow.loop', 'key.press', 'flow.wait', 'flow.if', 'key.press', 'key.press', 'flow.log']);
    expect(validateMacro(loot)).toEqual([]);

    const afk = createMacroFromTemplate('afk', { name: 'AFK' });
    expect(validateMacro(afk)).toEqual([]);
    expect(afk.actions[0].params.mode).toBe('infinite');
  });

  it('positions nodes without overlaps', () => {
    const loot = createMacroFromTemplate('lootgrabber', { name: 'Loot' });
    const seen = new Set<string>();
    for (const a of loot.actions) {
      const key = `${a.pos.x},${a.pos.y}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });
});

describe('unlinked helper', () => {
  it('addUnlinkedAction keeps the action out of the entry chain', () => {
    let b = appendToEntry(createEmptyMacro(), createAction('flow.wait'));
    b = { macro: addUnlinkedAction(b.macro, createAction('key.press')), id: b.id };
    expect(b.macro.actions).toHaveLength(2);
    expect(b.macro.connections).toHaveLength(0);
    const issue = validateMacro(b.macro).find((i) => /unlinked/.test(i.message));
    expect(issue).toBeTruthy();
    expect(getDef('key.press').role).toBe('action');
  });
});
