import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, CircleX, Info, X } from 'lucide-react';
import { useAppStore, type ToastKind } from '../../stores/appStore';
import { cx } from '../../utils/format';

const ICONS: Record<ToastKind, typeof Info> = {
  info: Info,
  success: CircleCheck,
  error: CircleX,
  warn: CircleAlert
};

export function Toasts() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;
  return createPortal(
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => {
        const Icon = ICONS[t.kind];
        return (
          <div key={t.id} className={cx('toast', `toast-${t.kind}`)}>
            <Icon size={16} className="toast-icon" />
            <div className="toast-text">
              <div className="toast-title">{t.title}</div>
              {t.message && <div className="toast-msg">{t.message}</div>}
            </div>
            <button className="icon-btn toast-close" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>,
    document.body
  );
}
