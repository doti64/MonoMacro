/** Name prompts and file import for the macro hierarchy. */
import { ASSET_TYPES, MAX_NAME, addAsset, assetNameError, getScript, renameAsset, scriptNameError, updateScriptInfo } from '@core/project';
import { toast, toastError, useAppStore } from '../../stores/appStore';
import { useEditorStore } from '../../stores/editorStore';

export function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** `owner`: the script a custom operation goes to. */
export function promptNewScript(kind: 'script' | 'operation', owner?: string): void {
  const isScript = kind === 'script';
  const doc = useEditorStore.getState().doc;
  const home = doc && !isScript ? getScript(doc, owner ?? doc.entry.id)?.info.name : undefined;
  useAppStore.getState().setPrompt({
    title: isScript ? 'New script' : `New custom operation in “${home}”`,
    message: isScript ? 'A script is a separate list of steps that other scripts can run. It can also hold custom operations.' : 'A custom operation is a reusable step. It appears in the action library under this script and can have inputs and outputs.',
    label: 'Name',
    placeholder: isScript ? 'e.g. Sell loot' : 'e.g. Click and wait',
    confirmLabel: 'Create',
    maxLength: MAX_NAME,
    validate: (name) => {
      const { doc } = useEditorStore.getState();
      return doc ? scriptNameError(doc, name) : null;
    },
    onSubmit: (name) => useEditorStore.getState().createScript(kind, name, owner)
  });
}

export function promptRenameScript(id: string): void {
  const { doc } = useEditorStore.getState();
  const info = doc && getScript(doc, id)?.info;
  if (!doc || !info) return;
  useAppStore.getState().setPrompt({
    title: `Rename “${info.name}”`,
    label: 'Name',
    initial: info.name,
    maxLength: MAX_NAME,
    validate: (name) => scriptNameError(doc, name, id),
    onSubmit: (name) => useEditorStore.getState().mutateDoc((m) => updateScriptInfo(m, id, { name: name.trim() }))
  });
}

export function promptRenameAsset(id: string): void {
  const { doc } = useEditorStore.getState();
  const asset = doc?.assets.find((a) => a.id === id);
  if (!doc || !asset) return;
  useAppStore.getState().setPrompt({
    title: `Rename “${asset.name}”`,
    label: 'Name',
    initial: asset.name,
    maxLength: MAX_NAME,
    validate: (name) => assetNameError(doc, name, id),
    onSubmit: (name) => useEditorStore.getState().mutateDoc((m) => renameAsset(m, id, name.trim()))
  });
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ''));
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}

export async function importAssets(files: File[]): Promise<void> {
  const macroId = useEditorStore.getState().doc?.id;
  for (const file of files) {
    try {
      const mime = ASSET_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? '';
      const { doc } = useEditorStore.getState();
      if (!doc) return;
      // Check type and size before reading the file.
      addAsset(doc, { name: file.name, mime, size: file.size, data: '' });
      const data = await readBase64(file);
      const current = useEditorStore.getState();
      if (!current.doc || current.doc.id !== macroId) return;
      const { macro, id } = addAsset(current.doc, { name: file.name, mime, size: file.size, data });
      current.mutateDoc(() => macro);
      useEditorStore.getState().showPanel(`asset:${id}`);
      toast('success', 'Asset added', file.name);
    } catch (err) {
      toastError(`Could not add ${file.name}`, err);
    }
  }
}
