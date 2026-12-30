/** Editor for pixel / random-chance conditions used by If and Loop blocks. */
import { Dices, Pipette, Variable } from 'lucide-react';
import { normalizeCondition, normalizeHexColor, type Condition } from '@core/conditions';
import { useEditorStore } from '../../stores/editorStore';
import { cx } from '../../utils/format';
import { NumberInput } from '../common/NumberInput';
import { ExpressionInput } from './ExpressionInput';
import { PickOnScreen } from './PickOnScreen';

interface ConditionEditorProps {
  value: unknown;
  onChange: (next: Condition) => void;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

export function ConditionEditor({ value, onChange }: ConditionEditorProps) {
  const beginGesture = useEditorStore((s) => s.beginGesture);
  const endGesture = useEditorStore((s) => s.endGesture);
  const cond = normalizeCondition(value);
  const isPixel = cond.type === 'pixel';

  const switchType = (type: Condition['type']): void => {
    if (type === cond.type) return;
    const next: Condition = type === 'expr' ? { type: 'expr', expression: 'true' } : type === 'chance' ? { type: 'chance', chance: cond.chance ?? 50 } : { type: 'pixel', x: 0, y: 0, color: '#ffffff', tolerance: 10 };
    // Discrete change: push one history entry.
    beginGesture();
    onChange(next);
    endGesture();
  };

  return (
    <div className="condition-editor">
      <div className="segmented segmented-sm cond-type-switch">
        <button type="button" className={cx(isPixel && 'active')} onClick={() => switchType('pixel')}>
          <Pipette size={12} />
          Pixel
        </button>
        <button type="button" className={cx(cond.type === 'chance' && 'active')} onClick={() => switchType('chance')}>
          <Dices size={12} />
          Chance
        </button>
        <button type="button" className={cx(cond.type === 'expr' && 'active')} onClick={() => switchType('expr')} title="Compare variables">
          <Variable size={12} />
          Variable
        </button>
      </div>

      {cond.type === 'expr' ? (
        <>
          <ExpressionInput value={cond.expression ?? ''} label="Condition" placeholder="e.g. count < 5" onChange={(expression) => onChange({ type: 'expr', expression })} />
          <p className="field-help">True when the expression is true, for example count &lt; 5 or mode == "fast" and tries &gt; 0.</p>
        </>
      ) : isPixel ? (
        <>
          <PickOnScreen
            label="Pick on screen"
            title="Click a pixel on the screen to fill in its position and color"
            onPick={(pixel) => {
              beginGesture();
              onChange({ ...cond, ...pixel, type: 'pixel' });
              endGesture();
            }}
          />
          <div className="cond-grid">
            <label className="cond-field">
              <span className="cond-label">X</span>
              <NumberInput
                className="input-sm"
                value={cond.x ?? 0}
                integer
                onChange={(n) => onChange({ ...cond, type: 'pixel', x: Math.round(n) })}
                onFocus={beginGesture}
                onBlur={endGesture}
              />
            </label>
            <label className="cond-field">
              <span className="cond-label">Y</span>
              <NumberInput
                className="input-sm"
                value={cond.y ?? 0}
                integer
                onChange={(n) => onChange({ ...cond, type: 'pixel', y: Math.round(n) })}
                onFocus={beginGesture}
                onBlur={endGesture}
              />
            </label>
            <label className="cond-field">
              <span className="cond-label">Colour</span>
              <div className="color-field">
                <input
                  type="color"
                  className="color-input"
                  value={cond.color ?? '#ffffff'}
                  onChange={(e) => onChange({ ...cond, type: 'pixel', color: normalizeHexColor(e.target.value) })}
                  onFocus={beginGesture}
                  onBlur={endGesture}
                  aria-label="Target colour"
                />
                <input
                  type="text"
                  className="input input-sm"
                  key={cond.color}
                  defaultValue={(cond.color ?? '#ffffff').toUpperCase()}
                  maxLength={7}
                  spellCheck={false}
                  aria-label="Target colour hex"
                  onFocus={beginGesture}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    if (HEX.test(raw)) onChange({ ...cond, type: 'pixel', color: raw.toLowerCase() });
                  }}
                  onBlur={(e) => {
                    e.target.value = normalizeHexColor(e.target.value, cond.color ?? '#ffffff').toUpperCase();
                    endGesture();
                  }}
                />
              </div>
            </label>
            <label className="cond-field">
              <span className="cond-label">Tolerance</span>
              <div className="range-field">
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={cond.tolerance ?? 10}
                  onPointerDown={beginGesture}
                  onPointerUp={endGesture}
                  onChange={(e) => onChange({ ...cond, type: 'pixel', tolerance: Number(e.target.value) })}
                  aria-label="Colour tolerance percent"
                />
                <NumberInput
                  className="input-sm"
                  value={cond.tolerance ?? 10}
                  integer
                  min={0}
                  max={100}
                  onChange={(n) => onChange({ ...cond, type: 'pixel', tolerance: Math.round(n) })}
                  onFocus={beginGesture}
                  onBlur={endGesture}
                />
                <span className="unit">%</span>
              </div>
            </label>
          </div>
          <p className="field-help">
            True when the real screen pixel at ({cond.x}, {cond.y}) is within ±{cond.tolerance}% of <span className="mono-hex">{(cond.color ?? '#ffffff').toUpperCase()}</span> on every colour channel. Dry runs read the real screen too.
          </p>
        </>
      ) : (
        <>
          <div className="range-field range-field-wide">
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={cond.chance ?? 50}
              onPointerDown={beginGesture}
              onPointerUp={endGesture}
              onChange={(e) => onChange({ type: 'chance', chance: Number(e.target.value) })}
              aria-label="Chance percent"
            />
            <NumberInput
              className="input-sm"
              value={cond.chance ?? 50}
              integer
              min={0}
              max={100}
              onChange={(n) => onChange({ type: 'chance', chance: Math.round(n) })}
              onFocus={beginGesture}
              onBlur={endGesture}
            />
            <span className="unit">%</span>
          </div>
          <p className="field-help">True with a {cond.chance}% probability each time it is checked. 50% is a fair coin flip; 100% is always true.</p>
        </>
      )}
    </div>
  );
}
