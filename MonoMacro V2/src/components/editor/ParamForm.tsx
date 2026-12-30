import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, SquareDashedMousePointer } from 'lucide-react';
import { comboFromDomEvent, normalizeCombo, parseCombo } from '@core/keys';
import type { ActionDefinition, ActionInstance, MacroAsset, ParamField, Params } from '@core/types';
import { boxOrigin, imageNames, isPoint } from '@core/actions/screen';
import { normalizeHexColor } from '@core/conditions';
import { bindingFor, sameTask, setBinding, taskNames } from '@core/project';
import { TAGS, brokenTag, hasTags, previewText, takesTags } from '@core/tags';
import { fileName } from '@shared/api';
import { toast, useAppStore } from '../../stores/appStore';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';
import { NumberInput } from '../common/NumberInput';
import { ConditionEditor } from './ConditionEditor';
import { PickOnScreen } from './PickOnScreen';
import { ExpressionInput, VariableSelect, useScope } from './ExpressionInput';
import { useTagSuggestions } from './TagSuggestions';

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

export function CheckSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={cx('switch', checked && 'on')} onClick={() => onChange(!checked)}>
      <span className="switch-thumb" />
    </button>
  );
}

/** Field types whose value can be calculated from variables. */
const BINDABLE = new Set<ParamField['type']>(['number', 'text', 'textarea', 'select', 'checkbox', 'key', 'color']);

/** Names of the variables that the active script can use. */
function useKnown(): ReadonlySet<string> {
  const scope = useScope();
  return useMemo(() => new Set(scope.map((v) => v.def.name)), [scope]);
}

function BindToggle({ field, action }: FieldProps) {
  const known = useKnown();
  const bound = action.bindings?.[field.key] !== undefined;
  return (
    <button
      type="button"
      className={cx('bind-toggle', bound && 'is-on')}
      aria-pressed={bound}
      aria-label={`Calculate ${field.label}`}
      title={bound ? 'Use a fixed value again' : 'Calculate this value with an expression, e.g. from a variable'}
      onClick={() => useEditorStore.getState().mutate((m) => setBinding(m, action.id, field.key, bound ? null : bindingFor(action.params[field.key], known)))}
    >
      f(x)
    </button>
  );
}

function FieldShell({ field, action, children, hint, tools }: { field: ParamField; action: ActionInstance; children: React.ReactNode; hint?: React.ReactNode; tools?: React.ReactNode }) {
  return (
    <div className="param-field">
      <div className="param-label">
        <span>{field.label}</span>
        <span className="param-key">{field.key}</span>
        {BINDABLE.has(field.type) && <BindToggle field={field} action={action} />}
        {tools}
      </div>
      {children}
      {hint && <div className="field-help">{hint}</div>}
      {!hint && field.help && <div className="field-help">{field.help}</div>}
    </div>
  );
}

const EXAMPLES = [
  ['upper(Weekday)', 'Functions work too: upper, lower, trim, replace, substring, split…'],
  ['format_time("MMM d, HH:mm")', 'Date and time in your own format'],
  ['random(1, 100)', 'A random number']
];

/** Buttons that insert a tag, plus a preview and a warning about tags that do not work. */
function TagHelp({ text, open, insert }: { text: string; open: boolean; insert: (tag: string) => void }) {
  const scope = useScope();
  const known = useKnown();
  const macro = useEditorStore((s) => s.doc?.name ?? '');
  const broken = text.includes('${') ? brokenTag(text, known) : null;
  const chip = (source: string, title: string) => (
    <button
      key={source}
      type="button"
      title={title}
      onPointerDown={(e) => {
        // Keep the focus (and the cursor position) in the field.
        e.preventDefault();
      }}
      onClick={() => insert(`\${${source}}`)}
    >
      {source}
    </button>
  );
  return (
    <>
      {open && (
        <div className="expr-names tag-names">
          {scope.filter((v) => v.def.type !== 'image').map(({ def, scope: kind }) => chip(def.name, `Value of this ${kind} variable`))}
          {TAGS.filter((t) => !known.has(t.name)).map((t) => chip(t.name, `${t.about}, e.g. ${t.example(new Date(), macro)}`))}
          {EXAMPLES.map(([source, title]) => chip(source, title))}
        </div>
      )}
      {broken && (
        <div className="field-help text-warn">
          {broken.tag} is used as plain text. {broken.problem}
        </div>
      )}
      {hasTags(text, known) && <div className="field-help tag-preview">Preview: {previewText(text, known, macro).slice(0, 300)}</div>}
    </>
  );
}

function TextField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const maxLength = field.type === 'text' || field.type === 'textarea' ? field.maxLength : undefined;
  const placeholder = field.type === 'text' || field.type === 'textarea' ? field.placeholder : undefined;
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const tags = takesTags(action.type, field);

  const scope = useScope();
  const macro = useEditorStore((s) => s.doc?.name ?? '');

  const replace = (text: string, cursor: number): boolean => {
    const el = ref.current;
    if (maxLength !== undefined && text.length > maxLength) {
      toast('error', 'The text would be too long');
      return false;
    }
    commit(field.key, text, document.activeElement !== el);
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(cursor, cursor);
    });
    return true;
  };
  const suggest = useTagSuggestions({ field: ref, scope, macro, replace });
  const insert = (tag: string): void => {
    const from = ref.current?.selectionStart ?? value.length;
    const to = ref.current?.selectionEnd ?? value.length;
    suggest.close();
    replace(value.slice(0, from) + tag + value.slice(to), from + tag.length);
  };
  const input = {
    ref,
    value,
    maxLength,
    placeholder,
    spellCheck: false,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      commit(field.key, e.target.value);
      if (tags) suggest.update(e.target.value, e.target.selectionStart ?? e.target.value.length);
    },
    onFocus: beginGesture,
    onBlur: () => {
      suggest.close();
      endGesture();
    },
    ...(tags && suggest.props)
  };
  const tools = tags && (
    <button type="button" className={cx('bind-toggle', open && 'is-on')} aria-expanded={open} aria-label={`Insert a tag into ${field.label}`} title="Insert the time, a variable or another value into this text" onClick={() => setOpen(!open)}>
      {'${ }'}
    </button>
  );
  const help = tags && <TagHelp text={value} open={open} insert={insert} />;

  if (field.type === 'textarea') {
    return (
      <FieldShell field={field} action={action} tools={tools}>
        <textarea {...input} className="textarea" rows={field.rows ?? 3} />
        {suggest.menu}
        {help}
      </FieldShell>
    );
  }
  return (
    <FieldShell field={field} action={action} tools={tools}>
      <input {...input} className="input" type="text" />
      {suggest.menu}
      {help}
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
        <PickOnScreen title="Pick the color from the screen" onPick={(pixel) => commit(field.key, pixel.color, true)} />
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
      <VariableSelect value={String(action.params[field.key] ?? '')} label={field.label} none={output ? 'Do not store' : 'Choose…'} newType={output ? (field.valueTypeOf?.(action.params) ?? field.valueType) : 'number'} only={output ? (field.valueType === 'image' ? 'images' : 'values') : undefined} onChange={(v) => commit(field.key, v, true)} />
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

/** One of the tasks that the macro starts, or all. */
function TaskField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const doc = useEditorStore((s) => s.doc);
  const names = useMemo(() => (doc ? taskNames(doc) : []), [doc]);
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string).trim() : '';
  const found = names.find((n) => sameTask(n, value));
  const missing = value !== '' && !found;
  return (
    <FieldShell field={field} action={action} hint={names.length === 0 ? 'The macro has no tasks yet. Select a step that runs a script or custom operation and turn on “Run as separate task”.' : undefined}>
      <select className={cx('select', missing && 'input-invalid')} value={found ?? value} aria-label={field.label} onChange={(e) => commit(field.key, e.target.value, true)}>
        <option value="">All tasks</option>
        {missing && <option value={value}>{value} (missing)</option>}
        {names.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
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

/** One of the applications that the user approved for memory access. */
function AppField({ field, action }: FieldProps) {
  const commit = useCommit(action);
  const enabled = useAppStore((s) => s.settings.allowMemory);
  const paths = useAppStore((s) => s.settings.memoryApps);
  const names = [...new Map(paths.map((p) => [fileName(p).toLowerCase(), fileName(p)])).values()];
  const value = typeof action.params[field.key] === 'string' ? (action.params[field.key] as string) : '';
  const found = names.find((n) => n.toLowerCase() === value.toLowerCase());
  const missing = value !== '' && !found;
  const problem = !enabled ? 'Memory access is off. Turn it on under Settings > Memory access.' : missing ? `${value} is not approved on this computer. Approve it under Settings > Memory access, or choose another one.` : null;
  return (
    <FieldShell
      field={field}
      action={action}
      hint={problem ? <span className="field-error">{problem}</span> : names.length === 0 ? 'Approve an application under Settings > Memory access first.' : 'Applications that you approved under Settings > Memory access.'}
    >
      <select className={cx('select', missing && 'input-invalid')} value={found ?? value} aria-label={field.label} onChange={(e) => commit(field.key, e.target.value, true)}>
        <option value="">Choose…</option>
        {missing && <option value={value}>{value} (not approved)</option>}
        {names.map((n) => (
          <option key={n} value={n}>
            {n}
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
    case 'task':
      return <TaskField field={field} action={action} />;
    case 'app':
      return <AppField field={field} action={action} />;
    case 'webhook':
      return <WebhookField field={field} action={action} />;
    case 'expression':
      return <ExpressionField field={field} action={action} />;
    default:
      return null;
  }
}

const NO_STEPS: ActionInstance[] = [];

/** Fills in fields of a step at once. Also replaces expressions in them. */
function fill(action: ActionInstance, values: Params): void {
  useEditorStore.getState().mutate((m) => {
    const fixed = Object.keys(values).reduce((next, key) => setBinding(next, action.id, key, null), m);
    return { ...fixed, actions: fixed.actions.map((a) => (a.id === action.id ? { ...a, params: { ...a.params, ...values } } : a)) };
  });
}

/** Fills in a position that the user clicks on the screen. */
function PointOnScreen({ action }: { action: ActionInstance }) {
  if (!isPoint(action.type)) return null;
  return (
    <div className="param-field">
      <PickOnScreen label="Pick on screen" title="Click a position on the screen" onPick={({ x, y }) => fill(action, { x, y })} />
      <div className="field-help">Click the position to fill in the values below. This window moves out of the way.</div>
    </div>
  );
}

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
      if (box) fill(action, { ...box });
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
          {f.key === 'x' && <PointOnScreen action={action} />}
          <ParamFieldView field={f} action={action} />
        </Fragment>
      ))}
    </div>
  );
}
