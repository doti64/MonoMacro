/** Strip above both editors that shows and switches the script being edited. */
import { Blocks, FileCode, Flag, SlidersHorizontal } from 'lucide-react';
import { getScript } from '@core/project';
import { useEditorStore } from '../../stores/editorStore';
import { pluralize } from '../../utils/format';

export function ScriptBar() {
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);
  const openScript = useEditorStore((s) => s.openScript);
  const ref = doc && getScript(doc, scriptId);
  // Macros with a single script do not need a switcher.
  if (!doc || !ref || doc.scripts.length + doc.operations.length === 0) return null;
  const { info, kind } = ref;
  const Icon = kind === 'entry' ? Flag : kind === 'operation' ? Blocks : FileCode;

  return (
    <div className="script-bar">
      <Icon size={13} />
      <select className="select" value={scriptId} aria-label="Script being edited" title="Switch script (Ctrl+PageUp / Ctrl+PageDown)" onChange={(e) => openScript(e.target.value)}>
        <option value={doc.entry.id}>{doc.entry.name}</option>
        {doc.scripts.length > 0 && (
          <optgroup label="Scripts">
            {doc.scripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </optgroup>
        )}
        {doc.operations.length > 0 && (
          <optgroup label="Custom operations">
            {doc.operations.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <span className="script-bar-note">
        {kind === 'entry' ? 'Runs when the macro starts' : `${kind === 'operation' ? 'Custom operation' : 'Script'} · ${pluralize(info.inputs.length, 'input')} · ${pluralize(info.outputs.length, 'output')}`}
      </span>
      <button type="button" className="btn btn-xs" onClick={() => openScript(scriptId)} title="Name, inputs, outputs and variables">
        <SlidersHorizontal size={11} />
        Script settings
      </button>
    </div>
  );
}
