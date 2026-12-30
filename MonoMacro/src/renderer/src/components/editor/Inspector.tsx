/**
 * Right-hand inspector. Shows (in priority order):
 *   - the selected group's settings,
 *   - the single selected step's properties,
 *   - a summary when several steps are selected,
 *   - the settings of the active script or an asset when chosen in the macro tree,
 *   - macro settings, validation issues and statistics when nothing is selected.
 */
import { useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRightToLine,
  Bug,
  Check,
  Copy,
  FolderClosed,
  Info,
  Layers,
  Palette,
  Power,
  Tags,
  Trash2,
  Ungroup,
  X
} from 'lucide-react';
import { nestedPorts } from '@core/flow';
import { countSteps, getScript, isCall, listScripts, stepDef } from '@core/project';
import { MACRO_COLORS, MACRO_ICONS } from '@core/icons';
import { GROUP_COLORS, updateAction, ungroup } from '@core/ops';
import { estimateLabel, validateActionInstance, validateMacro, type MacroIssue } from '@core/validate';
import { normalizeTag } from '@core/util';
import type { ActionDefinition, ActionInstance, Macro, MacroGroup, Params } from '@core/types';
import { useAppStore } from '../../stores/appStore';
import { sendDebugCommand, useBreakpoints, useDebugStore } from '../../stores/debugStore';
import { useEditorStore } from '../../stores/editorStore';
import { useRunStore } from '../../stores/runStore';
import { requestDeleteGroup, requestDeleteNodes, revealNode, toggleActionEnabled } from '../../stores/editorActions';
import { cx, fullDate, relativeTime } from '../../utils/format';
import { ActionGlyph, MacroGlyph, actionColor, portColor } from '../../utils/icons';
import { InspSection } from '../common/InspSection';
import { NumberInput } from '../common/NumberInput';
import { BreakpointButton } from './BreakpointButton';
import { ParamForm } from './ParamForm';
import { AssetPanel, CallForm, ScriptPanel, SharedVariables } from './ScriptPanel';

/* -------------------------------------------------------------------------- */
/* Small shared controls                                                      */
/* -------------------------------------------------------------------------- */

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={cx('switch', checked && 'on')} onClick={() => onChange(!checked)}>
      <span className="switch-thumb" />
    </button>
  );
}

function safeSummary(def: ActionDefinition, params: Params): string {
  try {
    return def.summary(params);
  } catch {
    return def.description;
  }
}

/* -------------------------------------------------------------------------- */
/* Single step inspector                                                      */
/* -------------------------------------------------------------------------- */

function ActionInspector({ doc, scriptId, macro, action }: { doc: Macro; scriptId: string; macro: Macro; action: ActionInstance }) {
  const def = stepDef(doc, action);
  const script = getScript(doc, scriptId);
  const error = validateActionInstance(action, script ? { macro: doc, info: script.info } : undefined);
  const group = action.groupId ? macro.groups.find((g) => g.id === action.groupId) : undefined;
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const duplicateSelection = useEditorStore((s) => s.duplicateSelection);
  const selectGroup = useEditorStore((s) => s.selectGroup);
  const color = actionColor(def);
  const summary = safeSummary(def, action.params);
  const nested = nestedPorts(def);
  const hasBreakpoint = useBreakpoints(macro.id).includes(action.id);
  const pausedHere = useRunStore((s) => !!s.paused && s.info?.macroId === macro.id);

  const commitField = (patch: Partial<ActionInstance>, history = false): void => {
    useEditorStore.getState().mutate((m) => updateAction(m, action.id, patch), { history });
  };

  return (
    <div className="inspector-scroll">
      <div className="insp-action-head">
        <span className="insp-action-icon" style={{ color, background: `${color}16`, borderColor: `${color}3a` }}>
          <ActionGlyph icon={def.icon} size={18} />
        </span>
        <div className="insp-action-titles">
          <div className="insp-action-title">{def.title}</div>
          <div className="insp-action-cat">
            <span style={{ color }}>{def.category}</span>
            <span className="meta-dot">·</span>
            <code>{action.id}</code>
          </div>
        </div>
        <BreakpointButton nodeId={action.id} active={hasBreakpoint} />
        <button
          type="button"
          className={cx('icon-btn', !action.enabled && 'insp-power-off')}
          title={action.enabled ? 'Disable this step (it will be skipped)' : 'Enable this step'}
          onClick={() => toggleActionEnabled(action.id)}
        >
          <Power size={15} />
        </button>
      </div>

      <div className="insp-summary-line" title={summary}>
        {summary}
      </div>

      {pausedHere && action.enabled && (
        <button type="button" className="btn btn-sm insp-run-to" onClick={() => sendDebugCommand({ type: 'run-to', nodeId: action.id })} title="Continue the paused run until this step is about to run">
          <ArrowRightToLine size={13} />
          Run to this step
        </button>
      )}

      {!action.enabled && (
        <div className="insp-disabled-note">
          <Info size={13} />
          <span>Disabled — this step is skipped when the macro runs.</span>
          <button className="btn btn-sm btn-ghost" onClick={() => toggleActionEnabled(action.id)}>
            Enable
          </button>
        </div>
      )}

      {error && (
        <div className="inline-error insp-error">
          <AlertCircle size={13} />
          <span>{error}</span>
        </div>
      )}

      {group && (
        <button
          type="button"
          className="insp-group-chip"
          style={{ '--gc': group.color } as CSSProperties}
          onClick={() => selectGroup(group.id)}
          title="Open group settings"
        >
          <span className="group-chip-dot" />
          <span className="insp-group-chip-name">{group.title}</span>
          <span className="insp-group-chip-hint">group ›</span>
        </button>
      )}

      <InspSection title="Label">
        <input
          className="input"
          type="text"
          value={action.label ?? ''}
          maxLength={80}
          placeholder={def.title}
          spellCheck={false}
          onChange={(e) => commitField({ label: e.target.value })}
          onFocus={beginGesture}
          onBlur={() => {
            const clean = (action.label ?? '').trim();
            if (clean !== (action.label ?? '')) commitField({ label: clean || undefined });
            endGesture();
          }}
        />
        <div className="field-help">Shown on the timeline card and canvas node instead of “{def.title}”.</div>
      </InspSection>

      <InspSection title={def.params.length > 0 ? 'Parameters' : 'Parameters'}>
        {isCall(action) ? <CallForm doc={doc} action={action} /> : <ParamForm def={def} action={action} />}
      </InspSection>

      <InspSection title="Note">
        <textarea
          className="textarea"
          rows={2}
          value={action.note ?? ''}
          maxLength={500}
          placeholder="A reminder for future you (optional)"
          spellCheck={false}
          onChange={(e) => commitField({ note: e.target.value })}
          onFocus={beginGesture}
          onBlur={endGesture}
        />
      </InspSection>

      {def.outputs.length > 0 && (
        <InspSection title="Exits">
          <div className="insp-ports">
            {def.outputs.map((p) => (
              <span key={p.id} className="insp-port-chip" title={p.hint ?? p.label}>
                <span className="insp-port-dot" style={{ background: portColor(p.id) }} />
                {p.label}
                {p.nested ? <span className="insp-port-nested">nested</span> : null}
              </span>
            ))}
          </div>
          <div className="field-help">
            {nested.length > 0
              ? 'Nested exits hold their own chains of steps. “Then”/“Else”/“Body” are drawn inside this card here and as separate branches on the canvas.'
              : '“Next” continues with the following step at the same level. Every exit can link to at most one step.'}
          </div>
        </InspSection>
      )}

      <div className="insp-btn-row">
        <button type="button" className="btn btn-sm" onClick={() => duplicateSelection([action.id])} title="Duplicate this step (Ctrl+D)">
          <Copy size={13} />
          Duplicate
        </button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => requestDeleteNodes([action.id])} title="Delete this step (Delete)">
          <Trash2 size={13} />
          Delete
        </button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Multiple selection                                                         */
/* -------------------------------------------------------------------------- */

function MultiInspector({ macro, ids }: { macro: Macro; ids: string[] }) {
  const actions = ids.map((id) => macro.actions.find((a) => a.id === id)).filter((a): a is ActionInstance => !!a);
  const groupSelection = useEditorStore((s) => s.groupSelection);
  const duplicateSelection = useEditorStore((s) => s.duplicateSelection);
  const clearSelection = useEditorStore((s) => s.clearSelection);

  return (
    <div className="inspector-scroll">
      <div className="insp-multi-head">
        <span className="insp-multi-icon">
          <Layers size={17} />
        </span>
        <div>
          <div className="insp-multi-title">{actions.length} steps selected</div>
          <div className="insp-multi-desc">Group them into a collapsible block, duplicate them or delete them together.</div>
        </div>
      </div>

      <div className="insp-member-list">
        {actions.map((a) => {
          const def = stepDef(macro, a);
          const color = actionColor(def);
          return (
            <button key={a.id} type="button" className="insp-member" onClick={() => revealNode(a.id)} title="Show only this step">
              <span className="insp-member-icon" style={{ color, background: `${color}14`, borderColor: `${color}33` }}>
                <ActionGlyph icon={def.icon} size={13} />
              </span>
              <span className="insp-member-text">
                <span className="insp-member-title">{a.label?.trim() || def.title}</span>
                <span className="insp-member-sub">{safeSummary(def, a.params)}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="insp-btn-col">
        <button type="button" className="btn btn-primary" onClick={() => groupSelection(ids)}>
          <Layers size={14} />
          Group selected steps
        </button>
        <button type="button" className="btn" onClick={() => duplicateSelection(ids)}>
          <Copy size={13} />
          Duplicate selected
        </button>
        <button type="button" className="btn btn-danger-ghost" onClick={() => requestDeleteNodes(ids)}>
          <Trash2 size={13} />
          Delete selected
        </button>
        <button type="button" className="btn btn-ghost" onClick={clearSelection}>
          Clear selection
        </button>
      </div>

      <p className="inspector-note">
        Tip: Ctrl+click (or use the checkboxes on timeline cards) to add or remove steps from the selection. Select a single step to edit its properties.
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Group inspector                                                            */
/* -------------------------------------------------------------------------- */

function GroupInspector({ macro, group }: { macro: Macro; group: MacroGroup }) {
  const members = macro.actions.filter((a) => a.groupId === group.id);
  const patchGroup = useEditorStore((s) => s.patchGroup);
  const clearSelection = useEditorStore((s) => s.clearSelection);
  const setSelection = useEditorStore((s) => s.setSelection);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);

  const setCollapsed = (key: 'collapsedSimple' | 'collapsedAdvanced', value: boolean): void => {
    useEditorStore.getState().mutate((m) => ({
      ...m,
      groups: m.groups.map((g) => (g.id === group.id ? { ...g, [key]: value } : g))
    }));
  };

  const ungroupNow = (): void => {
    useEditorStore.getState().mutate((m) => ungroup(m, group.id));
    clearSelection();
  };

  return (
    <div className="inspector-scroll">
      <div className="insp-group-head" style={{ '--gc': group.color } as CSSProperties}>
        <span className="insp-group-swatch" />
        <div>
          <div className="insp-group-name">{group.title}</div>
          <div className="insp-group-meta">
            {members.length} step{members.length === 1 ? '' : 's'} · {group.collapsedSimple ? 'collapsed in timeline' : 'expanded in timeline'}
          </div>
        </div>
      </div>

      <InspSection title="Title">
        <input
          className="input"
          type="text"
          value={group.title}
          maxLength={60}
          spellCheck={false}
          onChange={(e) => patchGroup(group.id, { title: e.target.value })}
          onFocus={beginGesture}
          onBlur={() => {
            const clean = group.title.trim() || 'Group';
            if (clean !== group.title) patchGroup(group.id, { title: clean });
            endGesture();
          }}
        />
      </InspSection>

      <InspSection title="Colour" icon={<Palette size={12} />}>
        <div className="color-row">
          {GROUP_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              title={c}
              className={cx('color-swatch', group.color.toLowerCase() === c.toLowerCase() && 'selected')}
              style={{ background: c, color: '#0a0d12' }}
              onClick={() => useEditorStore.getState().mutate((m) => ({ ...m, groups: m.groups.map((g) => (g.id === group.id ? { ...g, color: c } : g)) }))}
            >
              {group.color.toLowerCase() === c.toLowerCase() && <Check size={11} strokeWidth={3} />}
            </button>
          ))}
        </div>
      </InspSection>

      <InspSection title="Collapse">
        <div className="insp-switch-row">
          <div>
            <div className="insp-switch-title">Collapsed in Simple mode</div>
            <div className="field-help">Hides the group&apos;s cards behind its header in the timeline. The canvas always shows every node.</div>
          </div>
          <Switch checked={!!group.collapsedSimple} onChange={(v) => setCollapsed('collapsedSimple', v)} label="Collapsed in Simple mode" />
        </div>
      </InspSection>

      <InspSection title={`Steps in this group (${members.length})`}>
        <div className="insp-member-list">
          {members.map((a) => {
            const def = stepDef(macro, a);
            const color = group.color;
            return (
              <button key={a.id} type="button" className="insp-member" onClick={() => setSelection([a.id])} title="Select this step">
                <span className="insp-member-icon" style={{ color, background: `${color}14`, borderColor: `${color}33` }}>
                  <ActionGlyph icon={def.icon} size={13} />
                </span>
                <span className="insp-member-text">
                  <span className="insp-member-title">{a.label?.trim() || def.title}</span>
                  <span className="insp-member-sub">{safeSummary(def, a.params)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </InspSection>

      <div className="insp-btn-row">
        <button type="button" className="btn btn-sm" onClick={ungroupNow} title="Remove the group container; the steps stay in the macro">
          <Ungroup size={13} />
          Ungroup
        </button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => requestDeleteGroup(group.id)} title="Delete the group container; the steps stay in the macro">
          <Trash2 size={13} />
          Delete group
        </button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Macro settings + issues + stats                                            */
/* -------------------------------------------------------------------------- */

function IssueRow({ issue }: { issue: MacroIssue }) {
  const clickable = !!issue.nodeId;
  return (
    <div
      className={cx('issue-row', `issue-${issue.level}`, clickable && 'clickable')}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      title={clickable ? 'Show this step' : undefined}
      onClick={() => issue.nodeId && revealNode(issue.nodeId)}
      onKeyDown={(e) => {
        if (clickable && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          if (issue.nodeId) revealNode(issue.nodeId);
        }
      }}
    >
      {issue.level === 'error' ? <AlertCircle size={13} /> : <AlertTriangle size={13} />}
      <span>{issue.message}</span>
    </div>
  );
}

function BreakpointSection({ macro }: { macro: Macro }) {
  const ids = useBreakpoints(macro.id);
  const muted = useDebugStore((s) => s.muted);
  const setMuted = useDebugStore((s) => s.setMuted);
  const clear = useDebugStore((s) => s.clear);
  const steps = listScripts(macro).flatMap((s) => s.body.actions.filter((a) => ids.includes(a.id)).sort((a, b) => a.order - b.order));

  return (
    <InspSection
      title="Breakpoints"
      icon={<Bug size={12} />}
      aside={
        steps.length > 0 ? (
          <button type="button" className="btn btn-xs btn-ghost" onClick={clear} title="Remove all breakpoints of this macro">
            Clear all
          </button>
        ) : undefined
      }
    >
      {steps.length === 0 ? (
        <div className="field-help">Click the square on a step, or press B with steps selected. Runs started from the editor pause before that step.</div>
      ) : (
        <>
          <div className="bp-list">
            {steps.map((a) => {
              const def = stepDef(macro, a);
              return (
                <div key={a.id} className="bp-row">
                  <BreakpointButton nodeId={a.id} active />
                  <button type="button" className="bp-row-main" onClick={() => revealNode(a.id)} title="Show this step">
                    <span className="bp-row-title">{a.label?.trim() || def.title}</span>
                    <span className="bp-row-sub">{safeSummary(def, a.params)}</span>
                  </button>
                </div>
              );
            })}
          </div>
          <div className="insp-switch-row">
            <div>
              <div className="insp-switch-title">Ignore breakpoints</div>
              <div className="field-help">Keeps them in place, but runs do not pause.</div>
            </div>
            <Switch checked={muted} onChange={setMuted} label="Ignore breakpoints" />
          </div>
        </>
      )}
    </InspSection>
  );
}

function MacroPanel({ macro }: { macro: Macro }) {
  const folders = useAppStore((s) => s.folders);
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const [tagInput, setTagInput] = useState('');
  const issues = useMemo(() => validateMacro(macro), [macro]);
  const errorCount = issues.filter((i) => i.level === 'error').length;
  const warningCount = issues.filter((i) => i.level === 'warning').length;

  const patch = (p: Partial<Macro>, history = false): void => {
    useEditorStore.getState().mutate((m) => ({ ...m, ...p }), { history });
  };

  const addTag = (raw: string): void => {
    const t = normalizeTag(raw);
    if (!t) {
      setTagInput('');
      return;
    }
    if (macro.tags.includes(t) || macro.tags.length >= 12) {
      setTagInput('');
      return;
    }
    patch({ tags: [...macro.tags, t] }, true);
    setTagInput('');
  };

  const removeTag = (tag: string): void => {
    patch({ tags: macro.tags.filter((t) => t !== tag) }, true);
  };

  const onTagKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(tagInput);
    } else if (e.key === 'Backspace' && tagInput === '' && macro.tags.length > 0) {
      removeTag(macro.tags[macro.tags.length - 1]);
    }
  };

  const repeat = macro.settings.repeat;
  const isInfinite = repeat === 0;

  return (
    <div className="inspector-scroll">
      <div className="insp-macro-head">
        <span className="insp-macro-icon" style={{ color: macro.iconColor, background: `${macro.iconColor}16`, borderColor: `${macro.iconColor}40` }}>
          <MacroGlyph icon={macro.icon} size={22} color={macro.iconColor} />
        </span>
        <div className="insp-macro-head-text">
          <div className="insp-macro-name" title={macro.name}>
            {macro.name}
          </div>
          <div className="insp-macro-meta">
            Created {fullDate(macro.createdAt)} · edited {relativeTime(macro.updatedAt)}
          </div>
        </div>
      </div>

      <InspSection title="About">
        <label className="field">
          <span className="field-label">Name</span>
          <input
            className="input"
            type="text"
            value={macro.name}
            maxLength={80}
            spellCheck={false}
            onChange={(e) => patch({ name: e.target.value })}
            onFocus={beginGesture}
            onBlur={() => {
              const clean = macro.name.trim().slice(0, 80) || 'Untitled macro';
              if (clean !== macro.name) patch({ name: clean });
              endGesture();
            }}
          />
        </label>
        <label className="field">
          <span className="field-label">Description</span>
          <textarea
            className="textarea"
            rows={3}
            value={macro.description}
            maxLength={500}
            placeholder="What does this macro automate?"
            onChange={(e) => patch({ description: e.target.value })}
            onFocus={beginGesture}
            onBlur={endGesture}
          />
        </label>
        <label className="field">
          <span className="field-label">
            <Tags size={12} /> Tags
          </span>
          <div className="tag-input" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.focus()}>
            {macro.tags.map((t) => (
              <span key={t} className="tag-chip">
                #{t}
                <button
                  type="button"
                  aria-label={`Remove tag ${t}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeTag(t);
                  }}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
            <input
              type="text"
              value={tagInput}
              maxLength={24}
              placeholder={macro.tags.length === 0 ? 'Add tag, press Enter…' : 'Add tag…'}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={onTagKey}
              onBlur={() => {
                if (tagInput.trim()) addTag(tagInput);
              }}
            />
          </div>
        </label>
      </InspSection>

      <InspSection title="Icon & colour">
        <div className="icon-grid insp-icon-grid">
          {MACRO_ICONS.map((ic) => (
            <button
              key={ic.id}
              type="button"
              title={ic.label}
              className={cx('icon-pick', macro.icon === ic.id && 'selected')}
              style={macro.icon === ic.id ? { borderColor: macro.iconColor, color: macro.iconColor, background: `${macro.iconColor}18` } : undefined}
              onClick={() => patch({ icon: ic.id }, true)}
            >
              <MacroGlyph icon={ic.id} size={15} color={macro.icon === ic.id ? macro.iconColor : undefined} />
            </button>
          ))}
        </div>
        <div className="color-row">
          {MACRO_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              title={c}
              className={cx('color-swatch', macro.iconColor.toLowerCase() === c.toLowerCase() && 'selected')}
              style={{ background: c, color: '#0a0d12' }}
              onClick={() => patch({ iconColor: c }, true)}
            >
              {macro.iconColor.toLowerCase() === c.toLowerCase() && <Check size={11} strokeWidth={3} />}
            </button>
          ))}
        </div>
      </InspSection>

      <InspSection title="Organisation" icon={<FolderClosed size={12} />}>
        <label className="field">
          <span className="field-label">Folder</span>
          <select className="select" value={macro.folderId ?? ''} onChange={(e) => patch({ folderId: e.target.value || null }, true)}>
            <option value="">Unfiled</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <div className="insp-switch-row">
          <div>
            <div className="insp-switch-title">Favorite</div>
            <div className="field-help">Pinned to the Favorites view in the library.</div>
          </div>
          <Switch checked={macro.favorite} onChange={(v) => patch({ favorite: v }, true)} label="Favorite" />
        </div>
      </InspSection>

      <InspSection title="Playback" aside={<span className="insp-estimate" title="Estimated duration of one full run">{estimateLabel(macro)}</span>}>
        <div className="insp-grid-2">
          <label className="field">
            <span className="field-label">Whole-macro repeats</span>
            <NumberInput
              value={repeat}
              integer
              min={0}
              max={1_000_000}
              onChange={(n) => patch({ settings: { ...macro.settings, repeat: Math.round(n) } })}
              onFocus={beginGesture}
              onBlur={endGesture}
            />
          </label>
          <label className="field">
            <span className="field-label">Delay between repeats</span>
            <div className="input-unit">
              <NumberInput
                value={macro.settings.repeatDelayMs}
                integer
                min={0}
                max={600_000}
                step={10}
                disabled={repeat === 1}
                onChange={(n) => patch({ settings: { ...macro.settings, repeatDelayMs: Math.round(n) } })}
                onFocus={beginGesture}
                onBlur={endGesture}
              />
              <span className="unit">ms</span>
            </div>
          </label>
        </div>
        <div className="field-help">
          {isInfinite
            ? 'Set to 0 to repeat continuously until you stop the run (F8) or an End-macro step is reached.'
            : repeat === 1
              ? 'The macro runs once. Set repeats to 0 to loop until stopped.'
              : `The whole timeline runs ${repeat} times${macro.settings.repeatDelayMs > 0 ? `, pausing ${macro.settings.repeatDelayMs}ms in between` : ''}.`}
        </div>
      </InspSection>

      <InspSection
        title="Health check"
        aside={
          issues.length === 0 ? (
            <span className="insp-ok-chip">
              <Check size={11} /> Ready
            </span>
          ) : (
            <span className="insp-issue-counts">
              {errorCount > 0 && <span className="count-err">{errorCount} error{errorCount === 1 ? '' : 's'}</span>}
              {warningCount > 0 && <span className="count-warn">{warningCount} warning{warningCount === 1 ? '' : 's'}</span>}
            </span>
          )
        }
      >
        {issues.length === 0 ? (
          <div className="insp-ok">
            <Check size={13} /> No problems found — this macro is ready to run.
          </div>
        ) : (
          <div className="insp-issues">
            {issues.map((issue, i) => (
              <IssueRow key={i} issue={issue} />
            ))}
          </div>
        )}
      </InspSection>

      <SharedVariables doc={macro} />

      <BreakpointSection macro={macro} />

      <InspSection title="Statistics">
        <div className="insp-stats">
          <div className="insp-stat">
            <span>Total runs</span>
            <strong>{macro.stats.runs}</strong>
          </div>
          <div className="insp-stat">
            <span>Last run</span>
            <strong title={fullDate(macro.stats.lastRunAt)}>{macro.stats.lastRunAt ? relativeTime(macro.stats.lastRunAt) : 'Never'}</strong>
          </div>
          <div className="insp-stat">
            <span>Last result</span>
            <strong className={cx(macro.stats.lastRunStatus && `stat-${macro.stats.lastRunStatus}`)}>{macro.stats.lastRunStatus ?? '—'}</strong>
          </div>
          <div className="insp-stat">
            <span>Steps</span>
            <strong>{countSteps(macro)}</strong>
          </div>
        </div>
      </InspSection>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Inspector shell                                                            */
/* -------------------------------------------------------------------------- */

export function Inspector() {
  const doc = useEditorStore((s) => s.doc);
  const macro = useEditorStore((s) => s.macro);
  const scriptId = useEditorStore((s) => s.scriptId);
  const panel = useEditorStore((s) => s.panel);
  const selectedIds = useEditorStore((s) => s.selectedIds);
  const selectedGroupId = useEditorStore((s) => s.selectedGroupId);

  if (!doc || !macro) return <aside className="inspector" />;

  const validIds = selectedIds.filter((id) => macro.actions.some((a) => a.id === id));
  const group = selectedGroupId ? macro.groups.find((g) => g.id === selectedGroupId) : undefined;
  const asset = doc.assets.find((a) => panel === `asset:${a.id}`);

  let label = 'Macro settings';
  let body: ReactNode;
  if (group) {
    label = 'Group';
    body = <GroupInspector macro={macro} group={group} />;
  } else if (validIds.length === 1) {
    label = 'Step properties';
    body = <ActionInspector doc={doc} scriptId={scriptId} macro={macro} action={macro.actions.find((a) => a.id === validIds[0]) as ActionInstance} />;
  } else if (validIds.length > 1) {
    label = 'Multiple steps';
    body = <MultiInspector macro={macro} ids={validIds} />;
  } else if (asset) {
    label = 'Asset';
    body = <AssetPanel doc={doc} asset={asset} />;
  } else if (panel === 'script') {
    label = 'Script settings';
    body = <ScriptPanel doc={doc} scriptId={scriptId} />;
  } else {
    body = <MacroPanel macro={doc} />;
  }

  return (
    <aside className="inspector">
      <div className="panel-head">
        <span className="section-label">Inspector</span>
        <span className="panel-head-meta">{label}</span>
      </div>
      {body}
    </aside>
  );
}
