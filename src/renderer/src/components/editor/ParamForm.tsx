import { useEffect, useState } from 'react';
import { Keyboard } from 'lucide-react';
import { comboFromDomEvent, normalizeCombo, parseCombo } from '@core/keys';
import type { ActionDefinition, ActionInstance, ParamField, Params } from '@core/types';
import { normalizeHexColor } from '@core/conditions';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';
import { NumberInput } from '../common/NumberInput';
import { ConditionEditor } from './ConditionEditor';

type FieldProps = { field: ParamField; action: ActionInstance };

function useCommit(action: ActionInstance) {
  return (key: string, value: unknown, history = false): void => {
    useEditorStore.getState().mutate(
      (m) => ({
        ...m,
        actions: m.actions.map((a) => (a.id === action.id ? { ...a, params: { ...a.params, [key]: value } } : a))
      }),
      { history }
    );
  };
}

function CheckSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={cx('switch', checked && 'on')} onClick={() => onChange(!checked)}>
      <span className="switch-thumb" />
    </button>
  );
}

function FieldShell({ field, children, hint }: { field: ParamField; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="param-field">
      <div className="param-label">
        <span>{field.label}</span>
        <span className="param-key">{field.key}</span>
      </div>
      {children}
      {hint && <div className="field-help">{hint}</div>}
      {!hint && field.help && <div className="field-help">{field.help}</div>}
    </div>
  );
}

function TextField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const maxLength = field.type === 'text' || field.type === 'textarea' ? field.maxLength : undefined;
  const placeholder = field.type === 'text' || field.type === 'textarea' ? field.placeholder : undefined;

  if (field.type === 'textarea') {
    return (
      <FieldShell field={field}>
        <textarea
          className="textarea"
          rows={field.rows ?? 3}
          value={value}
          maxLength={maxLength}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => commit(field.key, e.target.value)}
          onFocus={beginGesture}
          onBlur={endGesture}
        />
      </FieldShell>
    );
  }
  return (
    <FieldShell field={field}>
      <input
        className="input"
        type="text"
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => commit(field.key, e.target.value)}
        onFocus={beginGesture}
        onBlur={endGesture}
      />
    </FieldShell>
  );
}

function NumberField({ field, action }: FieldProps) {
  if (field.type !== 'number') return null;
  const commit = useCommit(action);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const raw = action.params[field.key];
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  return (
    <FieldShell field={field}>
      <div className="input-unit">
        <NumberInput
          value={value}
          min={field.min}
          max={field.max}
          step={field.step}
          integer={field.integer}
          onChange={(n) => commit(field.key, n)}
          onFocus={beginGesture}
          onBlur={endGesture}
        />
        {field.unit && <span className="unit">{field.unit}</span>}
      </div>
    </FieldShell>
  );
}

function SelectField({ field, action }: FieldProps) {
  if (field.type !== 'select') return null;
  const commit = useCommit(action);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : (field.options[0]?.value ?? '');
  return (
    <FieldShell field={field}>
      <select className="select" value={value} onChange={(e) => commit(field.key, e.target.value, true)}>
        {field.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldShell>
  );
}

function CheckboxField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const checked = action.params[field.key] === true;
  return (
    <div className="param-check-row">
      <div className="param-check-text">
        <div className="param-check-title">{field.label}</div>
        {field.help && <div className="field-help">{field.help}</div>}
      </div>
      <CheckSwitch checked={checked} onChange={(v) => commit(field.key, v, true)} label={field.label} />
    </div>
  );
}

function ColorField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const value = normalizeHexColor(action.params[field.key], '#ffffff');
  const [hexDraft, setHexDraft] = useState(value.toUpperCase());
  useEffect(() => setHexDraft(value.toUpperCase()), [value]);
  return (
    <FieldShell field={field}>
      <div className="color-field">
        <input
          type="color"
          className="color-input"
          value={value}
          aria-label={field.label}
          onChange={(e) => commit(field.key, normalizeHexColor(e.target.value))}
          onFocus={beginGesture}
          onBlur={endGesture}
        />
        <input
          className="input"
          type="text"
          value={hexDraft}
          maxLength={7}
          spellCheck={false}
          onChange={(e) => {
            setHexDraft(e.target.value);
            const raw = e.target.value.trim();
            if (/^#[0-9a-fA-F]{6}$/.test(raw)) commit(field.key, raw.toLowerCase());
          }}
          onFocus={beginGesture}
          onBlur={() => {
            commit(field.key, value);
            setHexDraft(value.toUpperCase());
            endGesture();
          }}
        />
      </div>
    </FieldShell>
  );
}

function KeyField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const [capturing, setCapturing] = useState(false);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const parsed = parseCombo(value);
  const valid = !!parsed;
  const placeholder = field.type === 'key' ? field.placeholder : undefined;

  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        setCapturing(false);
        return;
      }
      const combo = comboFromDomEvent(e);
      if (!combo) return;
      beginGesture();
      commit(field.key, combo, false);
      endGesture();
      setCapturing(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capturing, field.key, beginGesture, commit, endGesture]);

  return (
    <FieldShell
      field={field}
      hint={
        capturing ? (
          <span className="key-capturing">Listening… press the key or combo now (Esc cancels).</span>
        ) : !valid && value.trim() !== '' ? (
          <span className="field-error">Unknown key name. Use A–Z, 0–9, F1–F24, Space, Enter, Ctrl+C…</span>
        ) : valid ? (
          <span>
            Sends <strong className="mono-accent">{parsed?.canonical}</strong> — modifiers are pressed first.
          </span>
        ) : (
          field.help ?? 'Type a key name such as Space or Ctrl+C, or capture it.'
        )
      }
    >
      <div className="key-row">
        <input
          className={cx('input', !valid && value.trim() !== '' && 'input-invalid')}
          type="text"
          value={value}
          placeholder={placeholder ?? 'e.g. Space or Ctrl+Shift+E'}
          spellCheck={false}
          onChange={(e) => {
            setCapturing(false);
            commit(field.key, e.target.value);
          }}
          onFocus={beginGesture}
          onBlur={() => {
            const canonical = normalizeCombo(value);
            if (canonical && canonical !== value) commit(field.key, canonical);
            setCapturing(false);
            endGesture();
          }}
        />
        <button
          type="button"
          className={cx('btn btn-sm key-capture-btn', capturing && 'btn-active')}
          onClick={() => setCapturing((v) => !v)}
          title="Press a key on your keyboard to capture it (Esc cancels)"
        >
          <Keyboard size={13} />
          {capturing ? 'Press keys…' : 'Capture'}
        </button>
      </div>
    </FieldShell>
  );
}

function ParamFieldView({ field, action }: FieldProps) {
  switch (field.type) {
    case 'number':
      return <NumberField field={field} action={action} />;
    case 'text':
    case 'textarea':
      return <TextField field={field} action={action} />;
    case 'select':
      return <SelectField field={field} action={action} />;
    case 'checkbox':
      return <CheckboxField field={field} action={action} />;
    case 'key':
      return <KeyField field={field} action={action} />;
    case 'color':
      return <ColorField field={field} action={action} />;
    case 'condition': {
      const commit = useCommit(action);
      return (
        <FieldShell field={field}>
          <ConditionEditor value={action.params[field.key]} onChange={(next) => commit(field.key, next)} />
        </FieldShell>
      );
    }
    default:
      return null;
  }
}

export function ParamForm({ def, action }: { def: ActionDefinition; action: ActionInstance }) {
  const params: Params = action.params;
  const fields = def.params.filter((f) => !f.showIf || f.showIf(params));
  if (fields.length === 0) {
    return <div className="inspector-note">This action has no settings — drop it in the timeline and it just works.</div>;
  }
  return (
    <div className="param-list">
      {fields.map((f) => (
        <ParamFieldView key={f.key} field={f} action={action} />
      ))}
    </div>
  );
}
