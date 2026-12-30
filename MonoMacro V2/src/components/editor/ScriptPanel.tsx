/** Inspector content for scripts and custom operations, their variables, calls and macro assets. */
import { useEffect, useState } from 'react';
import { SquareArrowOutUpRight, Pencil, Plus, Trash2, Variable, X } from 'lucide-react';
import { literalExpression } from '@core/expressions';
import {
  addVariable,
  assetUses,
  callMap,
  callsOf,
  callTarget,
  getScript,
  moveOperation,
  operationsOf,
  ownerOf,
  removeVariable,
  renameVariable,
  scriptNameError,
  setKeepInput,
  setTaskName,
  startsTask,
  taskName,
  updateScriptInfo,
  updateVariable,
  variableError,
  defaultValue,
  MAX_NAME,
  type Usage,
  type VariableList
} from '@core/project';
import { CALL_OPERATION } from '@core/actions/script';
import { setActionParam } from '@core/ops';
import type { ActionInstance, Macro, MacroAsset, MacroScript, VariableDef, ValueType } from '@core/types';
import { decodeText } from '@core/util';
import { requestDeleteAsset, requestDeleteScript, revealNode } from '../../stores/editorActions';
import { useEditorStore } from '../../stores/editorStore';
import { promptNewScript } from './projectPrompts';
import { cx, pluralize } from '../../utils/format';
import { InspSection } from '../common/InspSection';
import { ExpressionInput, VariableSelect } from './ExpressionInput';
import { CheckSwitch } from './ParamForm';
import { formatBytes, promptRenameAsset } from './projectPrompts';

/* -------------------------------------------------------------------------- */
/* Variables                                                                  */
/* -------------------------------------------------------------------------- */

function VariableRow({ doc, scriptId, list, def }: { doc: Macro; scriptId: string | null; list: VariableList; def: VariableDef }) {
  const mutateDoc = useEditorStore((s) => s.mutateDoc);
  const [name, setName] = useState(def.name);
  const [value, setValue] = useState(String(def.value));
  useEffect(() => setName(def.name), [def.name]);
  useEffect(() => setValue(String(def.value)), [def.value]);
  const nameError = variableError(doc, scriptId, name, def.id);
  const valueError = def.type === 'number' && (value.trim() === '' || !Number.isFinite(Number(value)));

  const blurOnEnter = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') e.currentTarget.blur();
  };
  const update = (patch: Partial<Pick<VariableDef, 'type' | 'value'>>): void => mutateDoc((m) => updateVariable(m, scriptId, list, def.id, patch));

  return (
    <div className="var-row">
      <input
        className={cx('input input-sm', nameError && 'input-invalid')}
        value={name}
        maxLength={40}
        spellCheck={false}
        aria-label="Variable name"
        title={nameError ?? 'Name — renaming also updates every step that uses it'}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={blurOnEnter}
        onBlur={() => {
          if (nameError) setName(def.name);
          else if (name !== def.name) mutateDoc((m) => renameVariable(m, scriptId, list, def.id, name));
        }}
      />
      <select
        className="select"
        value={def.type}
        aria-label={`Type of ${def.name}`}
        onChange={(e) => {
          const type = e.target.value as ValueType;
          update({ type, value: type === 'text' && def.type !== 'image' ? String(def.value) : defaultValue(type) });
        }}
      >
        <option value="number">number</option>
        <option value="text">text</option>
        <option value="boolean">yes/no</option>
        <option value="image">image</option>
      </select>
      {def.type === 'image' ? (
        <input className="input input-sm" value="" placeholder="no image" disabled aria-label={`Value of ${def.name}`} title="Filled during a run, for example by Capture screen" />
      ) : def.type === 'boolean' ? (
        <select className="select" value={String(def.value)} aria-label={`Value of ${def.name}`} onChange={(e) => update({ value: e.target.value === 'true' })}>
          <option value="false">false</option>
          <option value="true">true</option>
        </select>
      ) : (
        <input
          className={cx('input input-sm', valueError && 'input-invalid')}
          value={value}
          maxLength={1000}
          spellCheck={false}
          placeholder={def.type === 'text' ? 'empty' : '0'}
          aria-label={`Value of ${def.name}`}
          title={list === 'inputs' ? 'Used when the caller passes nothing' : 'Starting value'}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={blurOnEnter}
          onBlur={() => {
            if (valueError) setValue(String(def.value));
            else if (value !== String(def.value)) update({ value: def.type === 'number' ? Number(value) : value });
          }}
        />
      )}
      <button type="button" className="icon-btn icon-btn-xs danger-hover" title={`Remove ${def.name}`} aria-label={`Remove ${def.name}`} onClick={() => mutateDoc((m) => removeVariable(m, scriptId, list, def.id))}>
        <X size={12} />
      </button>
    </div>
  );
}

/** Editable list of variables. `scriptId` null edits the shared variables of the macro. */
export function VariableSection({ doc, scriptId, list, title, help }: { doc: Macro; scriptId: string | null; list: VariableList; title: string; help: string }) {
  const defs = scriptId === null ? doc.variables : (getScript(doc, scriptId)?.info[list] ?? []);
  return (
    <InspSection
      title={title}
      icon={<Variable size={12} />}
      aside={
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          aria-label={`Add to ${title.toLowerCase()}`}
          onClick={() => useEditorStore.getState().mutateDoc((m) => addVariable(m, scriptId, list).macro)}
        >
          <Plus size={11} />
          Add
        </button>
      }
    >
      {defs.map((def) => (
        <VariableRow key={def.id} doc={doc} scriptId={scriptId} list={list} def={def} />
      ))}
      <div className="field-help">{help}</div>
    </InspSection>
  );
}

export function SharedVariables({ doc }: { doc: Macro }) {
  return <VariableSection doc={doc} scriptId={null} list="variables" title="Shared variables" help="Visible in every script and custom operation. They keep their value until the run ends." />;
}

/* -------------------------------------------------------------------------- */
/* Script / custom operation settings                                         */
/* -------------------------------------------------------------------------- */

function UsageList({ uses, empty }: { uses: Usage[]; empty: string }) {
  if (uses.length === 0) return <div className="field-help">{empty}</div>;
  return (
    <div className="bp-list">
      {uses.map(({ script, action }) => (
        <div key={action.id} className="bp-row">
          <button type="button" className="bp-row-main" onClick={() => revealNode(action.id)} title="Show this step">
            <span className="bp-row-title">{script.info.name}</span>
            <span className="bp-row-sub">Step {action.order + 1}</span>
          </button>
        </div>
      ))}
    </div>
  );
}

/** The custom operations that a script defines. */
function OperationSection({ doc, scriptId }: { doc: Macro; scriptId: string }) {
  const operations = operationsOf(doc, scriptId);
  return (
    <InspSection title="Custom operations">
      {operations.length === 0 && <div className="field-help">Reusable steps that belong to this script. They appear together in the action library.</div>}
      {operations.length > 0 && (
        <div className="bp-list">
          {operations.map((o) => (
            <div key={o.id} className="bp-row">
              <button type="button" className="bp-row-main" onClick={() => useEditorStore.getState().openScript(o.id)} title="Open it in the editor">
                <span className="bp-row-title">{o.name}</span>
                <span className="bp-row-sub">{pluralize(o.actions.length, 'step')}</span>
              </button>
            </div>
          ))}
        </div>
      )}
      <button type="button" className="btn btn-sm" onClick={() => promptNewScript('operation', scriptId)}>
        <Plus size={12} />
        New custom operation
      </button>
    </InspSection>
  );
}

export function ScriptPanel({ doc, scriptId }: { doc: Macro; scriptId: string }) {
  const mutateDoc = useEditorStore((s) => s.mutateDoc);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const ref = getScript(doc, scriptId);
  const [name, setName] = useState(ref?.info.name ?? '');
  useEffect(() => setName(ref?.info.name ?? ''), [ref?.info.name, scriptId]);
  if (!ref) return null;
  const { info, kind } = ref;
  const nameError = scriptNameError(doc, name, info.id);
  const isEntry = kind === 'entry';
  const operation = doc.operations.find((o) => o.id === scriptId);
  const keepInput = !!(operation ?? doc.scripts.find((s) => s.id === scriptId))?.keepInput;

  return (
    <div className="inspector-scroll">
      <InspSection title={isEntry ? 'Main script' : kind === 'operation' ? 'Custom operation' : 'Script'}>
        <label className="field">
          <span className="field-label">Name</span>
          <input
            className={cx('input', nameError && 'input-invalid')}
            value={name}
            maxLength={MAX_NAME}
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            onBlur={() => {
              if (nameError) setName(info.name);
              else if (name.trim() !== info.name) mutateDoc((m) => updateScriptInfo(m, info.id, { name: name.trim() }));
            }}
          />
          {nameError && <span className="field-help field-error">{nameError}</span>}
        </label>
        <label className="field">
          <span className="field-label">Description</span>
          <textarea
            className="textarea"
            rows={2}
            value={info.description}
            maxLength={500}
            placeholder="What does it do?"
            onChange={(e) => mutateDoc((m) => updateScriptInfo(m, info.id, { description: e.target.value }), { history: false })}
            onFocus={beginGesture}
            onBlur={endGesture}
          />
        </label>
        {operation && (
          <label className="field">
            <span className="field-label">Belongs to</span>
            <select className="select" value={ownerOf(doc, operation).id} onChange={(e) => mutateDoc((m) => moveOperation(m, operation.id, e.target.value))}>
              {[doc.entry, ...doc.scripts].map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <span className="field-help">Only for organization: every script can use it.</span>
          </label>
        )}
        {!isEntry && (
          <div className="param-check-row">
            <div className="param-check-text">
              <div className="param-check-title">Keep mouse and keyboard</div>
              <div className="field-help">Other tasks wait with clicks and keys until this is done. For steps that belong together, such as holding a key while clicking. Do not use it for something that repeats forever.</div>
            </div>
            <CheckSwitch checked={keepInput} label="Keep mouse and keyboard" onChange={(on) => mutateDoc((m) => setKeepInput(m, info.id, on))} />
          </div>
        )}
        {isEntry && <div className="field-help">The entry point: this script runs when the macro starts.</div>}
      </InspSection>

      {!operation && <OperationSection doc={doc} scriptId={info.id} />}

      {(!isEntry || info.inputs.length > 0) && (
        <VariableSection doc={doc} scriptId={info.id} list="inputs" title="Inputs" help={isEntry ? 'The main script is not called, so inputs keep these values.' : 'Values passed in by the caller. The value here is used when the caller leaves an input empty.'} />
      )}
      {(!isEntry || info.outputs.length > 0) && (
        <VariableSection doc={doc} scriptId={info.id} list="outputs" title="Outputs" help="Values handed back to the caller. Fill them with Set variable steps." />
      )}
      <VariableSection doc={doc} scriptId={info.id} list="variables" title="Local variables" help="Only visible in this script. They start fresh every time it runs." />
      <SharedVariables doc={doc} />

      {!isEntry && (
        <>
          <InspSection title="Used by">
            <UsageList uses={callsOf(doc, info.id)} empty="No step runs this yet. Add it from the action library." />
          </InspSection>
          <div className="insp-btn-row">
            <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => requestDeleteScript(info.id)}>
              <Trash2 size={13} />
              Delete
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Call step                                                                  */
/* -------------------------------------------------------------------------- */

const TASK_CHOICES = [
  {
    key: 'taskAgain',
    label: 'If it is already running',
    options: [
      ['leave', 'Leave it running'],
      ['restart', 'Stop it and start again'],
      ['another', 'Start another one']
    ]
  },
  {
    key: 'taskError',
    label: 'If it fails',
    options: [
      ['stop', 'Stop the macro'],
      ['continue', 'Stop only this task']
    ]
  },
  {
    key: 'taskEnd',
    label: 'When the main script ends',
    options: [
      ['finish', 'Let it finish'],
      ['stop', 'Stop it']
    ],
    help: 'Choose “Stop it” for tasks that repeat forever, or the macro never ends.'
  }
];

/** Whether and how a call runs beside the script that contains it. */
function TaskSection({ doc, action }: { doc: Macro; action: ActionInstance }) {
  const mutate = useEditorStore((s) => s.mutate);
  const on = startsTask(action);
  const own = typeof action.params.taskName === 'string' ? action.params.taskName : '';
  const [name, setName] = useState(own);
  useEffect(() => setName(own), [own, action.id]);
  const set = (key: string, value: unknown): void => mutate((m) => setActionParam(m, action.id, key, value));

  return (
    <>
      <div className="param-check-row">
        <div className="param-check-text">
          <div className="param-check-title">Run as separate task</div>
          <div className="field-help">The next step starts right away while this runs at the same time.</div>
        </div>
        <CheckSwitch checked={on} label="Run as separate task" onChange={(v) => set('task', v)} />
      </div>
      {on && (
        <>
          <label className="param-field">
            <span className="param-label">
              <span>Task name</span>
            </span>
            <input
              className="input"
              value={name}
              maxLength={MAX_NAME}
              placeholder={taskName(doc, { ...action, params: { ...action.params, taskName: '' } })}
              spellCheck={false}
              aria-label="Task name"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              onBlur={() => {
                setName(name.trim());
                if (name.trim() !== own) useEditorStore.getState().mutateDoc((m) => setTaskName(m, action.id, name));
              }}
            />
            <span className="field-help">Used in the run log and by the steps under Tasks. Renaming also updates those steps.</span>
          </label>
          {TASK_CHOICES.map(({ key, label, options, help }) => (
            <label key={key} className="param-field">
              <span className="param-label">
                <span>{label}</span>
              </span>
              <select className="select" value={options.some(([v]) => v === action.params[key]) ? String(action.params[key]) : options[0][0]} aria-label={label} onChange={(e) => set(key, e.target.value)}>
                {options.map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </select>
              {help && <span className="field-help">{help}</span>}
            </label>
          ))}
        </>
      )}
    </>
  );
}

/** Target, inputs and outputs of a step that runs a script or custom operation. */
export function CallForm({ doc, action }: { doc: Macro; action: ActionInstance }) {
  const mutate = useEditorStore((s) => s.mutate);
  const targetId = callTarget(action);
  const target = getScript(doc, targetId);
  const option = (s: MacroScript) => (
    <option key={s.id} value={s.id}>
      {s.name}
    </option>
  );
  const args = callMap(action, 'args');
  const results = callMap(action, 'results');

  const setEntry = (key: 'args' | 'results', id: string, value: string, history: boolean): void => {
    // Read the current step: a new variable may have been created just before.
    mutate((m) => {
      const current = m.actions.find((a) => a.id === action.id);
      return current ? setActionParam(m, action.id, key, { ...callMap(current, key), [id]: value }) : m;
    }, { history });
  };

  return (
    <div className="param-list">
      <div className="param-field">
        <div className="param-label">
          <span>Runs</span>
        </div>
        <div className="key-row">
          <select className="select" value={target ? targetId : ''} aria-label="Script to run" onChange={(e) => mutate((m) => setActionParam(m, action.id, 'target', e.target.value))}>
            {!target && <option value="">Choose…</option>}
            {target?.kind === 'entry' && <option value={targetId}>{target.info.name}</option>}
            {action.type === CALL_OPERATION
              ? [doc.entry, ...doc.scripts].map((s) => {
                  const own = operationsOf(doc, s.id);
                  return own.length > 0 && <optgroup key={s.id} label={s.name}>{own.map(option)}</optgroup>;
                })
              : doc.scripts.map(option)}
          </select>
          <button type="button" className="btn btn-sm" disabled={!target} onClick={() => useEditorStore.getState().openScript(targetId)} title="Open it in the editor. Changes apply to every step that uses it.">
            <SquareArrowOutUpRight size={12} />
            Open
          </button>
        </div>
      </div>
      {target?.info.inputs.map((input) => (
        <div key={input.id} className="param-field">
          <div className="param-label">
            <span>{input.name}</span>
            <span className="param-key">input · {input.type}</span>
          </div>
          <ExpressionInput
            value={args[input.id] ?? ''}
            label={`Input ${input.name}`}
            placeholder={`default: ${literalExpression(input.value)}`}
            optional
            onChange={(v) => setEntry('args', input.id, v, false)}
          />
        </div>
      ))}
      {target?.info.outputs.map((output) => (
        <div key={output.id} className="param-field">
          <div className="param-label">
            <span>{output.name}</span>
            <span className="param-key">output · {output.type}</span>
          </div>
          <VariableSelect value={results[output.id] ?? ''} label={`Store output ${output.name} in`} none="Do not store" shared={startsTask(action)} newType={output.type} onChange={(v) => setEntry('results', output.id, v, true)} />
          {startsTask(action) && <div className="field-help">Stored when the task is done. Only shared variables are possible.</div>}
        </div>
      ))}
      {target && target.info.inputs.length + target.info.outputs.length === 0 && <div className="field-help">It has no inputs or outputs. Open it to add some.</div>}
      {target && <TaskSection doc={doc} action={action} />}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Asset                                                                      */
/* -------------------------------------------------------------------------- */

export function AssetPanel({ doc, asset }: { doc: Macro; asset: MacroAsset }) {
  return (
    <div className="inspector-scroll">
      <InspSection title="Asset">
        <div className="asset-name">{asset.name}</div>
        <div className="field-help">
          {asset.mime} · {formatBytes(asset.size)}
        </div>
        {asset.mime.startsWith('image/') ? (
          <img className="asset-image" src={`data:${asset.mime};base64,${asset.data}`} alt={asset.name} />
        ) : (
          <pre className="asset-text">{decodeText(asset.data).slice(0, 4000)}</pre>
        )}
      </InspSection>
      <InspSection title="Used by" aside={<span className="panel-head-meta">{pluralize(assetUses(doc, asset.id).length, 'step')}</span>}>
        <UsageList uses={assetUses(doc, asset.id)} empty="Not used yet. Add a “Copy asset to clipboard” step to use it." />
      </InspSection>
      <div className="insp-btn-row">
        <button type="button" className="btn btn-sm" onClick={() => promptRenameAsset(asset.id)}>
          <Pencil size={13} />
          Rename
        </button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => requestDeleteAsset(asset.id)}>
          <Trash2 size={13} />
          Delete
        </button>
      </div>
    </div>
  );
}

