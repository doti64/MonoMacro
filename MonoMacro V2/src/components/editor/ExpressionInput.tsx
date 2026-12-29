/** Inputs for expressions and variables, aware of what is in scope in the active script. */
import { useMemo, useRef, useState } from 'react';
import { FUNCTION_USAGE, expressionError } from '@core/expressions';
import { addVariable, getScript, variableError, variablesInScope, type ScopedVariable } from '@core/project';
import { useAppStore } from '../../stores/appStore';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';

const NEW = '\n';

/** Variables visible in the active script. */
export function useScope(): ScopedVariable[] {
  const doc = useEditorStore((s) => s.doc);
  const scriptId = useEditorStore((s) => s.scriptId);
  return useMemo(() => {
    const ref = doc && getScript(doc, scriptId);
    return doc && ref ? variablesInScope(doc, ref.info) : [];
  }, [doc, scriptId]);
}

interface ExpressionInputProps {
  value: string;
  label: string;
  placeholder?: string;
  /** An empty field is fine (e.g. inputs with a default value). */
  optional?: boolean;
  onChange: (value: string) => void;
}

export function ExpressionInput({ value, label, placeholder, optional, onChange }: ExpressionInputProps) {
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const scope = useScope();
  const ref = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const problem = optional && !value.trim() ? null : expressionError(value, new Set(scope.map((v) => v.def.name)));

  const insert = (name: string): void => {
    const el = ref.current;
    const from = el?.selectionStart ?? value.length;
    const to = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, from) + name + value.slice(to));
    window.requestAnimationFrame(() => el?.setSelectionRange(from + name.length, from + name.length));
  };

  return (
    <div className="expr-input">
      <input
        ref={ref}
        className={cx('input', problem && 'input-invalid')}
        type="text"
        value={value}
        maxLength={1000}
        placeholder={placeholder}
        aria-label={label}
        spellCheck={false}
        title={`Numbers, "text", true / false, + - * / %, == != < >, and / or / not\n${FUNCTION_USAGE.join('  ')}`}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => {
          setFocused(true);
          beginGesture();
        }}
        onBlur={() => {
          setFocused(false);
          endGesture();
        }}
      />
      {focused && scope.length > 0 && (
        <div className="expr-names">
          {scope.map(({ def, scope: kind }) => (
            <button
              key={def.id}
              type="button"
              tabIndex={-1}
              title={`Insert ${kind} variable (${def.type})`}
              onPointerDown={(e) => {
                // Keep the focus (and the cursor position) in the field.
                e.preventDefault();
                insert(def.name);
              }}
            >
              {def.name}
            </button>
          ))}
        </div>
      )}
      {problem && <div className="field-help field-error">{problem}</div>}
    </div>
  );
}

const SCOPE_LABELS: Array<[ScopedVariable['scope'], string]> = [
  ['output', 'Outputs'],
  ['local', 'Local variables'],
  ['input', 'Inputs'],
  ['shared', 'Shared variables']
];

export function VariableSelect({ value, label, none, onChange }: { value: string; label: string; none: string; onChange: (name: string) => void }) {
  const scope = useScope();
  const missing = value !== '' && !scope.some((v) => v.def.name === value);

  const create = (): void => {
    const { doc, scriptId } = useEditorStore.getState();
    if (!doc) return;
    useAppStore.getState().setPrompt({
      title: 'New local variable',
      message: 'It exists while this script runs and starts as the number 0. Change its type and starting value in the script settings.',
      label: 'Name',
      placeholder: 'e.g. count',
      confirmLabel: 'Create variable',
      maxLength: 40,
      validate: (name) => variableError(useEditorStore.getState().doc ?? doc, scriptId, name.trim()),
      onSubmit: (name) => {
        useEditorStore.getState().mutateDoc((m) => addVariable(m, scriptId, 'variables', { name: name.trim() }).macro);
        onChange(name.trim());
      }
    });
  };

  return (
    <select className={cx('select', missing && 'input-invalid')} value={value} aria-label={label} onChange={(e) => (e.target.value === NEW ? create() : onChange(e.target.value))}>
      <option value="">{none}</option>
      {missing && <option value={value}>{value} (missing)</option>}
      {SCOPE_LABELS.map(([kind, title]) => {
        const list = scope.filter((v) => v.scope === kind);
        return list.length === 0 ? null : (
          <optgroup key={kind} label={title}>
            {list.map(({ def }) => (
              <option key={def.id} value={def.name}>
                {def.name}
              </option>
            ))}
          </optgroup>
        );
      })}
      <option value={NEW}>+ New local variable…</option>
    </select>
  );
}
