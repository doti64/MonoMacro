/** Inputs for expressions and variables, aware of what is in scope in the active script. */
import { useMemo, useRef, useState } from 'react';
import { FUNCTION_USAGE, expressionError } from '@core/expressions';
import { TAGS } from '@core/tags';
import { addVariable, getScript, variableError, variablesInScope, type ScopedVariable } from '@core/project';
import type { ValueType } from '@core/types';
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
        title={`Numbers, "text", true / false, + - * / %, == != < >, and / or / not\n${FUNCTION_USAGE.join('  ')}\nBuilt-in values: ${TAGS.map((t) => t.name).join('  ')}`}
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

const START = { number: 'the number 0', text: 'an empty text', boolean: 'false', image: 'an empty image' };

export function VariableSelect({ value, label, none, newType = 'number', only, shared, onChange }: { value: string; label: string; none: string; newType?: ValueType; /** Which variables to offer; default: all. */ only?: 'images' | 'values'; /** Offers only shared variables. */ shared?: boolean; onChange: (name: string) => void }) {
  const scope = useScope().filter((v) => !shared || v.scope === 'shared').filter((v) => !only || v.def.name === value || (v.def.type === 'image') === (only === 'images'));
  const missing = value !== '' && !scope.some((v) => v.def.name === value);

  const create = (): void => {
    const { doc, scriptId } = useEditorStore.getState();
    if (!doc) return;
    useAppStore.getState().setPrompt({
      title: shared ? 'New shared variable' : 'New local variable',
      message: `${shared ? 'Every script can use it. It' : 'It exists while this script runs and'} starts as ${START[newType]}. Change its type and starting value in the script settings.`,
      label: 'Name',
      placeholder: 'e.g. count',
      confirmLabel: 'Create variable',
      maxLength: 40,
      validate: (name) => {
        const current = useEditorStore.getState().doc ?? doc;
        // A local variable of the same name would hide a shared one.
        return variableError(current, scriptId, name.trim()) ?? (shared ? variableError(current, null, name.trim()) : null);
      },
      onSubmit: (name) => {
        useEditorStore.getState().mutateDoc((m) => addVariable(m, shared ? null : scriptId, 'variables', { name: name.trim(), type: newType }).macro);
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
      <option value={NEW}>+ New {shared ? 'shared' : 'local'} variable…</option>
    </select>
  );
}
