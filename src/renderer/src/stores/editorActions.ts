/** Composite editor actions that need confirmation dialogs or cross-component events. */
import { getDef } from '@core/flow';
import { removeNodes } from '@core/ops';
import { confirmAction, toast, useAppStore } from './appStore';
import { useEditorStore } from './editorStore';

/** Selects a step and asks the active editor to scroll / pan it into view. */
export function revealNode(nodeId: string): void {
  useEditorStore.getState().setSelection([nodeId]);
  window.setTimeout(() => window.dispatchEvent(new CustomEvent('mm:reveal-node', { detail: nodeId })), 30);
}

/** Confirms (when enabled in settings) and deletes steps with their nested children. */
export function requestDeleteNodes(ids: string[]): void {
  const state = useEditorStore.getState();
  const macro = state.macro;
  if (!macro || ids.length === 0) return;
  const valid = [...new Set(ids)].filter((id) => macro.actions.some((a) => a.id === id));
  if (valid.length === 0) return;
  const after = removeNodes(macro, valid);
  const removed = macro.actions.length - after.actions.length;
  if (removed === 0) return;
  const titles = valid.map((id) => {
    const a = macro.actions.find((x) => x.id === id);
    return a ? a.label?.trim() || getDef(a.type).title : 'Step';
  });
  const nested = removed > valid.length;
  const title = removed === 1 ? `Delete “${titles[0]}”?` : `Delete ${removed} steps?`;
  const message =
    valid.length === 1
      ? nested
        ? `“${titles[0]}” and the ${removed - 1} step${removed - 1 === 1 ? '' : 's'} nested inside it will be removed.`
        : `“${titles[0]}” will be removed from the macro.`
      : `${titles.slice(0, 3).map((t) => `“${t}”`).join(', ')}${valid.length > 3 ? ` and ${valid.length - 3} more` : ''}${nested ? ` — ${removed} steps in total including nested branches` : ''}.`;
  confirmAction(
    {
      title,
      message,
      detail: 'You can undo this with Ctrl+Z.',
      confirmLabel: removed === 1 ? 'Delete step' : `Delete ${removed} steps`,
      danger: true,
      onConfirm: () => {
        useEditorStore.getState().deleteNodes(valid);
      }
    },
    true
  );
}

export function requestDeleteGroup(groupId: string): void {
  const state = useEditorStore.getState();
  const macro = state.macro;
  const group = macro?.groups.find((g) => g.id === groupId);
  if (!macro || !group) return;
  const members = macro.actions.filter((a) => a.groupId === groupId);
  confirmAction(
    {
      title: `Delete group “${group.title}”?`,
      message: `The ${members.length} step${members.length === 1 ? '' : 's'} in this group are kept; only the group container is removed.`,
      confirmLabel: 'Delete group',
      danger: true,
      onConfirm: () => {
        useEditorStore.getState().mutate((m) => {
          const actions = m.actions.map((a) => (a.groupId === groupId ? { ...a, groupId: null } : a));
          return { ...m, actions, groups: m.groups.filter((g) => g.id !== groupId) };
        });
        useEditorStore.setState({ selectedGroupId: null });
      }
    },
    true
  );
}

/** Toggles the enabled flag of a step. */
export function toggleActionEnabled(id: string): void {
  const state = useEditorStore.getState();
  const action = state.macro?.actions.find((a) => a.id === id);
  if (!action) return;
  state.mutate(
    (m) => ({ ...m, actions: m.actions.map((a) => (a.id === id ? { ...a, enabled: !a.enabled } : a)) }),
    { history: true }
  );
  if (action.enabled) toast('info', 'Step disabled', `${action.label?.trim() || getDef(action.type).title} will be skipped when the macro runs.`);
}

export function saveWithFeedback(): void {
  void useEditorStore
    .getState()
    .saveNow()
    .then((ok) => {
      if (ok) useAppStore.getState().pushToast('success', 'Saved', 'All changes are on disk.');
      else useAppStore.getState().pushToast('error', 'Could not save', useEditorStore.getState().saveError ?? 'Unknown error');
    });
}
