import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../../utils/format';

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onClick: () => void;
}

interface MenuButtonProps {
  items: MenuItem[];
  trigger: ReactNode;
  title?: string;
  ariaLabel?: string;
  className?: string;
  align?: 'left' | 'right';
  menuWidth?: number;
}

/** A button that opens a portal-rendered dropdown menu positioned next to it. */
export function MenuButton({ items, trigger, title, ariaLabel, className, align = 'right', menuWidth = 200 }: MenuButtonProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<'below' | 'above'>('below');

  const place = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const estimatedH = menuRef.current?.offsetHeight ?? items.length * 30 + 12;
    const below = rect.bottom + 4;
    const fitsBelow = below + estimatedH <= window.innerHeight - 8;
    const top = fitsBelow ? below : Math.max(8, rect.top - 4 - estimatedH);
    const left = align === 'right' ? rect.right - menuWidth : rect.left;
    setPlacement(fitsBelow ? 'below' : 'above');
    setPos({ top, left: Math.max(8, Math.min(left, window.innerWidth - menuWidth - 8)) });
  }, [align, items.length, menuWidth]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    const close = (): void => setOpen(false);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={cx(className ?? 'icon-btn', open && 'active')}
        title={title}
        aria-label={ariaLabel ?? title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={cx('menu', placement === 'above' && 'menu-above')}
            style={{ top: pos.top, left: pos.left, width: menuWidth }}
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
          >
            {items.map((item, i) => (
              <div key={`${item.label}-${i}`}>
                {item.separatorBefore && <div className="menu-sep" />}
                <button
                  type="button"
                  role="menuitem"
                  className={cx('menu-item', item.danger && 'danger')}
                  disabled={item.disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    item.onClick();
                  }}
                >
                  {item.icon && <span className="menu-item-icon">{item.icon}</span>}
                  <span className="menu-item-label">{item.label}</span>
                  {item.hint && <span className="menu-item-hint">{item.hint}</span>}
                </button>
              </div>
            ))}
          </div>,
          document.body
        )}
    </>
  );
}
