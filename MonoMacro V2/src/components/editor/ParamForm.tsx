import { Fragment, useEffect, useState } from 'react';
import { Keyboard, SquareDashedMousePointer } from 'lucide-react';
import { comboFromDomEvent, normalizeCombo, parseCombo } from '@core/keys';
import type { ActionDefinition, ActionInstance, MacroAsset, ParamField, Params } from '@core/types';
import { boxOrigin, imageNames } from '@core/actions/screen';
import { normalizeHexColor } from '@core/conditions';
import { bindingFor, setBinding } from '@core/project';
import { toast, useAppStore } from '../../stores/appStore';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';
import { NumberInput } from '../common/NumberInput';
import { ConditionEditor } from './ConditionEditor';
import { ExpressionInput, VariableSelect } from './ExpressionInput';

const NO_ASSETS: MacroAsset[] = [];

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

/** Field types whose value can be calculated from variables. */
const BINDABLE = new Set<ParamField['type']>(['number', 'text', 'textarea', 'select', 'checkbox', 'key', 'color']);

function BindToggle({ field, action }: FieldProps) {
  const bound = action.bindings?.[field.key] !== undefined;
  return (
    <button
      type="button"
      className={cx('bind-toggle', bound && 'is-on')}
      aria-pressed={bound}
      aria-label={`Calculate ${field.label}`}
      title={bound ? 'Use a fixed value again' : 'Calculate this value with an expression, e.g. from a variable'}
      onClick={() => useEditorStore.getState().mutate((m) => setBinding(m, action.id, field.key, bound ? null : bindingFor(action.params[field.key])))}
    >
      f(x)
    </button>
  );
}

function FieldShell({ field, action, children, hint }: { field: ParamField; action: ActionInstance; children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="param-field">
      <div className="param-label">
        <span>{field.label}</span>
        <span className="param-key">{field.key}</span>
        {BINDABLE.has(field.type) && <BindToggle field={field} action={action} />}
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
      <FieldShell field={field} action={action}>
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
    <FieldShell field={field} action={action}>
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
    <FieldShell field={field} action={action}>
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
    <FieldShell field={field} action={action}>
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
      <BindToggle field={field} action={action} />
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
    <FieldShell field={field} action={action}>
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
      action={action}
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

function AssetField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const assets = useEditorStore((s) => s.doc?.assets ?? NO_ASSETS);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const missing = value !== '' && !assets.some((a) => a.id === value);
  return (
    <FieldShell field={field} action={action}>
      <select className={cx('select', missing && 'input-invalid')} value={value} aria-label={field.label} onChange={(e) => commit(field.key, e.target.value, true)}>
        <option value="">Choose…</option>
        {missing && <option value={value}>(deleted asset)</option>}
        {assets.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    </FieldShell>
  );
}

function VariableField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const output = field.type === 'output';
  return (
    <FieldShell field={field} action={action}>
      <VariableSelect value={String(action.params[field.key] ?? '')} label={field.label} none={output ? 'Do not store' : 'Choose…'} newType={output ? field.valueType : 'number'} only={output ? (field.valueType === 'image' ? 'images' : 'values') : undefined} onChange={(v) => commit(field.key, v, true)} />
    </FieldShell>
  );
}

/** Image variables that a step uses, in order. */
function ImagesField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  if (field.type !== 'images') return null;
  const names = imageNames(action.params, field.key);
  const set = (index: number, name: string): void => commit(field.key, name ? [...names.slice(0, index), name, ...names.slice(index + 1)] : names.filter((_, i) => i !== index), true);
  // An empty choice at the end adds one more.
  const rows = names.length < field.max ? [...names, ''] : names;
  return (
    <FieldShell field={field} action={action}>
      <div className="image-list">
        {rows.map((name, i) => (
          <VariableSelect
            key={i}
            value={name}
            label={field.max > 1 ? `${field.label} ${i + 1}` : field.label}
            none={name ? 'Remove' : field.max === 1 ? 'Choose…' : names.length ? 'Add another image…' : 'No images'}
            newType="image"
            only="images"
            onChange={(v) => set(i, v)}
          />
        ))}
      </div>
    </FieldShell>
  );
}

function WebhookField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const webhooks = useAppStore((s) => s.webhooks);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const missing = value !== '' && !webhooks.some((w) => w.id === value);
  return (
    <FieldShell
      field={field}
      action={action}
      hint={missing ? <span className="field-error">This webhook is not set up on this computer. Choose another one.</span> : webhooks.length === 0 ? 'Add a webhook under Settings > Discord webhooks first.' : undefined}
    >
      <select className={cx('select', missing && 'input-invalid')} value={value} aria-label={field.label} onChange={(e) => commit(field.key, e.target.value, true)}>
        <option value="">Choose…</option>
        {missing && <option value={value}>(missing webhook)</option>}
        {webhooks.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
    </FieldShell>
  );
}

function ExpressionField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const placeholder = field.type === 'expression' ? field.placeholder : undefined;
  return (
    <FieldShell field={field} action={action}>
      <ExpressionInput value={String(action.params[field.key] ?? '')} label={field.label} placeholder={placeholder} onChange={(v) => commit(field.key, v)} />
    </FieldShell>
  );
}

function ParamFieldView({ field, action }: FieldProps) {
  const bound = BINDABLE.has(field.type) ? action.bindings?.[field.key] : undefined;
  if (bound !== undefined) {
    return (
      <FieldShell field={field} action={action}>
        <ExpressionInput
          value={bound}
          label={field.label}
          onChange={(v) => useEditorStore.getState().mutate((m) => setBinding(m, action.id, field.key, v), { history: false })}
        />
      </FieldShell>
    );
  }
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
        <FieldShell field={field} action={action}>
          <ConditionEditor value={action.params[field.key]} onChange={(next) => commit(field.key, next)} />
        </FieldShell>
      );
    }
    case 'asset':
      return <AssetField field={field} action={action} />;
    case 'variable':
    case 'output':
      return <VariableField field={field} action={action} />;
    case 'images':
      return <ImagesField field={field} action={action} />;
    case 'webhook':
      return <WebhookField field={field} action={action} />;
    case 'expression':
      return <ExpressionField field={field} action={action} />;
    default:
      return null;
  }
}

const NO_STEPS: ActionInstance[] = [];

/** Fills in position and size from a box that the user draws on the screen. */
function SelectOnScreen({ action }: { action: ActionInstance }) {
  const steps = useEditorStore((s) => s.macro?.actions ?? NO_STEPS);
  const [busy, setBusy] = useState(false);
  const origin = boxOrigin(action, steps);
  if (origin === undefined) return null;

  const select = async (): Promise<void> => {
    setBusy(true);
    try {
      const box = await window.monomacro.screen.select(origin);
      if (!box) return;
      useEditorStore.getState().mutate((m) => {
        // The drawn values also replace expressions.
        const fixed = Object.keys(box).reduce((next, key) => setBinding(next, action.id, key, null), m);
        return { ...fixed, actions: fixed.actions.map((a) => (a.id === action.id ? { ...a, params: { ...a.params, ...box } } : a)) };
      });
    } catch (err) {
      toast('error', 'Could not select on screen', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="param-field">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void select()}>
        <SquareDashedMousePointer size={13} />
        Select on screen
      </button>
      <div className="field-help">
        {origin ? 'Drag a box around it where the image is captured. This window moves out of the way.' : 'Drag a box to fill in the values below. This window moves out of the way.'}
      </div>
    </div>
  );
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
        <Fragment key={f.key}>
          {f.key === 'x' && <SelectOnScreen action={action} />}
          <ParamFieldView field={f} action={action} />
        </Fragment>
      ))}
    </div>
  );
}
