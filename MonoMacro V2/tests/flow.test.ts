import { describe, expect, it } from 'vitest';
import { createEmptyMacro } from '@core/factory';
import { compileFlow, getDef, isDownstream, parseFlow } from '@core/flow';
import {
  appendToEntry,
  connectPorts,
  createAction,
  disconnectConnection,
  disconnectPort,
  duplicateNodes,
  groupActions,
  insertNewAction,
  moveNode,
  removeNodes,
  ungroup
} from '@core/ops';
import type { Macro } from '@core/types';
import { validateMacro } from '@core/validate';

function linear(types: string[]): { macro: Macro; ids: string[] } {
  let macro = createEmptyMacro({ name: 'Linear' });
  const ids: string[] = [];
  for (const t of types) {
    const res = appendToEntry(macro, createAction(t));
    macro = res.macro;
    ids.push(res.id);
  }
  return { macro, ids };
}

function chainIds(macro: Macro): string[] {
  const f = parseFlow(macro);
  return f.entry.map((n) => n.id);
}

describe('flow structure', () => {
  it('builds a linear chain with deterministic connections', () => {
    const { macro, ids } = linear(['mouse.move', 'flow.wait', 'mouse.click']);
    expect(chainIds(macro)).toEqual(ids);
    expect(macro.connections).toEqual([
      { id: `${ids[0]}:out`, from: ids[0], fromPort: 'out', to: ids[1] },
      { id: `${ids[1]}:out`, from: ids[1], fromPort: 'out', to: ids[2] }
    ]);
    const orders = macro.actions.map((a) => [a.id, a.order]);
    expect(orders).toEqual([
      [ids[0], 0],
      [ids[1], 1],
      [ids[2], 2]
    ]);
  });

  it('keeps nested branches in the forest and assigns pre-order timeline order', () => {
    let { macro } = linear([]);
    const loop = createAction('flow.loop');
    const wait = createAction('flow.wait');
    const after = createAction('flow.log');
    macro = appendToEntry(macro, loop).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 }, wait).macro;
    macro = insertNewAction(macro, { kind: 'after', nodeId: loop.id }, after).macro;

    const f = parseFlow(macro);
    expect(f.entry.map((n) => n.id)).toEqual([loop.id, after.id]);
    expect(f.entry[0].children.body.map((n) => n.id)).toEqual([wait.id]);
    const order = Object.fromEntries(macro.actions.map((a) => [a.id, a.order]));
    expect(order).toEqual({ [loop.id]: 0, [wait.id]: 1, [after.id]: 2 });

    // compileFlow(parseFlow) is stable.
    const compiled = compileFlow(parseFlow(macro), macro.actions);
    expect(compiled.connections).toEqual(macro.connections);
  });

  it('handles if blocks with Then/Else chains and continuation', () => {
    let macro = createEmptyMacro();
    const cond = createAction('flow.if');
    const a = createAction('key.press');
    const b = createAction('key.press');
    const c = createAction('flow.wait');
    macro = appendToEntry(macro, cond).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: cond.id, port: 'true' }, index: 0 }, a).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: cond.id, port: 'false' }, index: 0 }, b).macro;
    macro = insertNewAction(macro, { kind: 'after', nodeId: cond.id }, c).macro;

    const f = parseFlow(macro);
    expect(f.entry.map((n) => n.id)).toEqual([cond.id, c.id]);
    expect(f.entry[0].children.true.map((n) => n.id)).toEqual([a.id]);
    expect(f.entry[0].children.false.map((n) => n.id)).toEqual([b.id]);
    expect(macro.connections.filter((x) => x.from === cond.id).map((x) => x.fromPort).sort()).toEqual(['false', 'out', 'true']);
  });
});

describe('reordering and moving', () => {
  it('moves a card down and up within the entry chain', () => {
    const { macro, ids } = linear(['flow.wait', 'key.press', 'mouse.click']);
    const moved = moveNode(macro, ids[0], { kind: 'after', nodeId: ids[2] });
    expect(chainIds(moved)).toEqual([ids[1], ids[2], ids[0]]);
    const back = moveNode(moved, ids[0], { kind: 'before', nodeId: ids[1] });
    expect(chainIds(back)).toEqual([ids[0], ids[1], ids[2]]);
  });

  it('moving a block before itself is a no-op', () => {
    const { macro, ids } = linear(['flow.wait', 'key.press']);
    expect(chainIds(moveNode(macro, ids[0], { kind: 'before', nodeId: ids[0] }))).toEqual(ids);
    expect(chainIds(moveNode(macro, ids[0], { kind: 'after', nodeId: ids[0] }))).toEqual(ids);
  });

  it('moves cards into and out of a loop body and refuses moving a block into itself', () => {
    let { macro } = linear([]);
    const loop = createAction('flow.loop');
    const w1 = createAction('flow.wait');
    const w2 = createAction('flow.wait');
    macro = appendToEntry(macro, loop).macro;
    macro = appendToEntry(macro, w1).macro;
    macro = appendToEntry(macro, w2).macro;

    const intoBody = moveNode(macro, w1.id, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 });
    let f = parseFlow(intoBody);
    expect(f.entry.map((n) => n.id)).toEqual([loop.id, w2.id]);
    expect(f.entry[0].children.body.map((n) => n.id)).toEqual([w1.id]);

    const impossible = moveNode(intoBody, loop.id, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 });
    expect(impossible).toBe(intoBody);

    const out = moveNode(intoBody, w1.id, { kind: 'after', nodeId: loop.id });
    f = parseFlow(out);
    expect(f.entry.map((n) => n.id)).toEqual([loop.id, w1.id, w2.id]);
    expect(f.entry[0].children.body).toEqual([]);
  });

  it('moves a control block together with its nested steps', () => {
    let macro = createEmptyMacro();
    const loop = createAction('flow.loop');
    const inner = createAction('flow.wait');
    const tail = createAction('key.press');
    macro = appendToEntry(macro, loop).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 }, inner).macro;
    macro = appendToEntry(macro, tail).macro;

    const moved = moveNode(macro, loop.id, { kind: 'after', nodeId: tail.id });
    const f = parseFlow(moved);
    expect(f.entry.map((n) => n.id)).toEqual([tail.id, loop.id]);
    expect(f.entry[1].children.body.map((n) => n.id)).toEqual([inner.id]);
  });
});

describe('delete and duplicate', () => {
  it('deleting a control block removes its nested steps but keeps the continuation', () => {
    let macro = createEmptyMacro();
    const loop = createAction('flow.loop');
    const inner = createAction('flow.wait');
    const tail = createAction('key.press');
    macro = appendToEntry(macro, loop).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 }, inner).macro;
    macro = appendToEntry(macro, tail).macro;

    const after = removeNodes(macro, inner.id);
    expect(after.actions.map((a) => a.id)).toEqual([loop.id, tail.id]);
    expect(parseFlow(after).entry[0].children.body).toEqual([]);

    const afterLoop = removeNodes(after, loop.id);
    expect(afterLoop.actions.map((a) => a.id)).toEqual([tail.id]);
    expect(chainIds(afterLoop)).toEqual([tail.id]);
  });

  it('duplicates a subtree with fresh ids and inserts it after the original', () => {
    let macro = createEmptyMacro();
    const loop = createAction('flow.loop');
    const inner = createAction('flow.wait');
    const tail = createAction('key.press');
    macro = appendToEntry(macro, loop).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: loop.id, port: 'body' }, index: 0 }, inner).macro;
    macro = appendToEntry(macro, tail).macro;
    macro.actions.find((a) => a.id === inner.id)!.params.ms = 777;

    const { macro: dup, newIds } = duplicateNodes(macro, [loop.id]);
    expect(newIds).toHaveLength(1);
    const f = parseFlow(dup);
    expect(f.entry.map((n) => n.id)).toEqual([loop.id, newIds[0], tail.id]);
    const cloneInner = f.entry[1].children.body[0];
    expect(cloneInner.id).not.toBe(inner.id);
    expect(dup.actions.find((a) => a.id === cloneInner.id)!.params.ms).toBe(777);
    expect(dup.actions).toHaveLength(5);
  });
});

describe('connections (advanced)', () => {
  it('connects two unlinked chains and normalises order', () => {
    let { macro, ids } = linear(['flow.wait']);
    const extra = createAction('key.press');
    macro = appendToEntry(macro, extra).macro;
    // Detach the second action by disconnecting the first one.
    macro = disconnectPort(macro, ids[0], 'out');
    expect(parseFlow(macro).unlinked.map((c) => c.map((n) => n.id))).toEqual([[extra.id]]);

    const res = connectPorts(macro, ids[0], 'out', extra.id);
    expect(res.ok).toBe(true);
    expect(chainIds(res.macro)).toEqual([ids[0], extra.id]);
    expect(parseFlow(res.macro).unlinked).toEqual([]);
  });

  it('prevents cycles and self-connections', () => {
    const { macro, ids } = linear(['flow.wait', 'key.press', 'mouse.click']);
    expect(connectPorts(macro, ids[2], 'out', ids[0]).ok).toBe(false);
    expect(connectPorts(macro, ids[1], 'out', ids[0]).ok).toBe(false);
    expect(connectPorts(macro, ids[0], 'out', ids[0]).ok).toBe(false);
    expect(isDownstream(macro, ids[0], ids[2])).toBe(true);
    expect(isDownstream(macro, ids[2], ids[0])).toBe(false);
  });

  it('replaces the existing edge of an output port and detaches the old target', () => {
    let { macro, ids } = linear(['flow.wait', 'key.press', 'mouse.click']);
    const other = createAction('flow.log');
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: null, port: '' }, index: 0 }, other).macro; // becomes entry root
    // entry: [other, wait, key, click]; connect wait.out -> click (replaces wait->key; key becomes unlinked)
    const res = connectPorts(macro, ids[0], 'out', ids[2]);
    expect(res.ok).toBe(true);
    const f = parseFlow(res.macro);
    expect(f.entry.map((n) => n.id)).toEqual([other.id, ids[0], ids[2]]);
    expect(f.unlinked.map((c) => c.map((n) => n.id))).toEqual([[ids[1]]]);
  });

  it('re-wires an action whose input is already connected', () => {
    const { macro: lin, ids } = linear(['flow.wait', 'key.press', 'mouse.click', 'flow.log']);
    // Detach key.out so click -> log become a separate chain: [wait, key] and [click, log] (unlinked).
    const two = disconnectPort(lin, ids[1], 'out');
    expect(parseFlow(two).unlinked.map((c) => c.map((n) => n.id))).toEqual([[ids[2], ids[3]]]);

    // Connect log.out -> key.press: key's existing incoming edge (wait.out) is replaced.
    const res = connectPorts(two, ids[3], 'out', ids[1]);
    expect(res.ok).toBe(true);
    const f = parseFlow(res.macro);
    expect(f.entry.map((n) => n.id)).toEqual([ids[0]]);
    expect(f.unlinked.map((c) => c.map((n) => n.id))).toEqual([[ids[2], ids[3], ids[1]]]);
    const incoming = res.macro.connections.map((c) => c.to);
    expect(new Set(incoming).size).toBe(incoming.length);
    expect(res.macro.connections.some((c) => c.from === ids[0])).toBe(false);
  });

  it('connects to nested ports and disconnects by connection id', () => {
    let macro = createEmptyMacro();
    const cond = createAction('flow.if');
    const a = createAction('key.press');
    const b = createAction('key.press');
    macro = appendToEntry(macro, cond).macro;
    macro = appendToEntry(macro, a).macro;
    macro = appendToEntry(macro, b).macro; // cond -> a -> b

    // Move b into the Then branch: connect cond.true -> b.
    let res = connectPorts(macro, cond.id, 'true', b.id);
    expect(res.ok).toBe(true);
    let f = parseFlow(res.macro);
    expect(f.entry.map((n) => n.id)).toEqual([cond.id, a.id]);
    expect(f.entry[0].children.true.map((n) => n.id)).toEqual([b.id]);

    // Reconnect Then to a (a was continuation, b becomes... head replaced by a, b unlinked)
    res = connectPorts(res.macro, cond.id, 'true', a.id);
    expect(res.ok).toBe(true);
    f = parseFlow(res.macro);
    expect(f.entry.map((n) => n.id)).toEqual([cond.id]);
    expect(f.entry[0].children.true.map((n) => n.id)).toEqual([a.id]);
    expect(f.unlinked.map((c) => c.map((n) => n.id))).toEqual([[b.id]]);

    const conn = res.macro.connections.find((c) => c.from === cond.id && c.fromPort === 'true')!;
    const disconnected = disconnectConnection(res.macro, conn.id);
    f = parseFlow(disconnected);
    expect(f.entry[0].children.true).toEqual([]);
    expect(f.unlinked.map((c) => c.map((n) => n.id))).toEqual([[b.id], [a.id]]);
  });
});

describe('groups', () => {
  it('groups, re-groups and ungroups actions', () => {
    const { macro, ids } = linear(['flow.wait', 'key.press', 'mouse.click']);
    const g1 = groupActions(macro, [ids[0], ids[1]]);
    expect(g1.groupId).toBeTruthy();
    expect(g1.macro.actions.filter((a) => a.groupId === g1.groupId).map((a) => a.id)).toEqual([ids[0], ids[1]]);
    expect(g1.macro.groups).toHaveLength(1);

    // Grouping actions that are already all in one group returns the same group.
    expect(groupActions(g1.macro, [ids[0], ids[1]]).groupId).toBe(g1.groupId);
    expect(groupActions(g1.macro, [ids[0], ids[1]]).macro).toBe(g1.macro);

    // Moving one member to a new group leaves the old group with one member.
    const g2 = groupActions(g1.macro, [ids[1], ids[2]]);
    expect(g2.groupId).not.toBe(g1.groupId);
    expect(g2.macro.groups).toHaveLength(2);
    expect(g2.macro.actions.find((a) => a.id === ids[2])!.groupId).toBe(g2.groupId);

    const un = ungroup(g2.macro, g2.groupId);
    expect(un.groups.map((g) => g.id)).toEqual([g1.groupId]);
    expect(un.actions.find((a) => a.id === ids[2])!.groupId).toBeNull();
  });

  it('removing the last member prunes the group', () => {
    const { macro, ids } = linear(['flow.wait', 'key.press']);
    const g = groupActions(macro, [ids[0], ids[1]]);
    const removed = removeNodes(g.macro, [ids[0], ids[1]]);
    expect(removed.groups).toEqual([]);
  });
});

describe('validation', () => {
  it('flags empty macros, invalid params, unlinked chains and misplaced break', () => {
    const empty = validateMacro(createEmptyMacro());
    expect(empty.some((i) => i.level === 'error')).toBe(true);

    let macro = createEmptyMacro();
    const badKey = createAction('key.press', { params: { key: 'NotAKey', holdMs: 40 } });
    const brk = createAction('flow.break');
    macro = appendToEntry(macro, badKey).macro;
    macro = appendToEntry(macro, brk).macro;
    const issues = validateMacro(macro);
    expect(issues.some((i) => i.level === 'error' && i.nodeId === badKey.id)).toBe(true);
    expect(issues.some((i) => i.level === 'warning' && i.nodeId === brk.id)).toBe(true);

    const fixed = { ...macro, actions: macro.actions.map((a) => (a.id === badKey.id ? { ...a, params: { key: 'Ctrl+Shift+A', holdMs: 40 } } : a)) };
    expect(validateMacro(fixed).some((i) => i.nodeId === badKey.id)).toBe(false);

    // Unlinked chains produce a warning.
    const detached = disconnectPort(macro, badKey.id, 'out');
    expect(validateMacro(detached).some((i) => i.level === 'warning' && /unlinked/i.test(i.message))).toBe(true);
  });

  it('warns about empty loop bodies and unlinked chains', () => {
    let macro = createEmptyMacro();
    const loop = createAction('flow.loop');
    const extra = createAction('flow.wait');
    macro = appendToEntry(macro, loop).macro;
    macro = insertNewAction(macro, { kind: 'slot', slot: { parentId: null, port: '' }, index: 0 }, extra).macro;
    // extra was inserted before loop so loop is the continuation; detach by removing the link
    macro = disconnectPort(macro, extra.id, 'out');
    const issues = validateMacro(macro);
    expect(issues.some((i) => i.level === 'warning' && i.nodeId === loop.id)).toBe(true);
    expect(issues.some((i) => i.level === 'warning' && /unlinked/i.test(i.message) && i.nodeId === loop.id)).toBe(true);
  });
});

describe('registry', () => {
  it('exposes built-in action categories and ports', () => {
    expect(getDef('flow.if').outputs.map((o) => o.id)).toEqual(['true', 'false', 'out']);
    expect(getDef('flow.loop').outputs.map((o) => o.id)).toEqual(['body', 'done']);
    expect(getDef('no.such.action').role).toBe('action');
  });
});
