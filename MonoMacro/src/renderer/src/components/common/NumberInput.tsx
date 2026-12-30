import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { cx } from '../../utils/format';

interface NumberInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'> {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
}

/**
 * Numeric input that lets you type intermediate values (empty, "-", "1.")
 * while committing valid numbers immediately. Clamps and rounds on blur.
 */
export function NumberInput({ value, onChange, min, max, step, integer, className, onFocus, onBlur, onKeyDown, ...rest }: NumberInputProps) {
  const [draft, setDraft] = useState(() => String(value));
  const focused = useRef(false);

  useEffect(() => {
    if (!focused.current) setDraft(String(value));
  }, [value]);

  const normalize = (n: number): number => {
    let v = n;
    if (integer) v = Math.round(v);
    if (min !== undefined) v = Math.max(min, v);
    if (max !== undefined) v = Math.min(max, v);
    return v;
  };

  return (
    <input
      {...rest}
      type="number"
      className={cx('input', 'number-input', className)}
      value={draft}
      min={min}
      max={max}
      step={step ?? (integer ? 1 : 'any')}
      onFocus={(e) => {
        focused.current = true;
        onFocus?.(e);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() === '') return;
        const n = Number(raw);
        if (!Number.isFinite(n)) return;
        onChange(integer ? Math.round(n) : n);
      }}
      onBlur={(e) => {
        focused.current = false;
        const raw = draft.trim();
        const parsed = raw === '' ? value : Number(raw);
        const n = normalize(Number.isFinite(parsed) ? parsed : value);
        if (n !== value) onChange(n);
        setDraft(String(n));
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        onKeyDown?.(e);
      }}
    />
  );
}
