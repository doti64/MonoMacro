import { useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { errorMessage, useAppStore } from '../../stores/appStore';
import { Modal } from './Modal';

export function ConfirmDialog() {
  const req = useAppStore((s) => s.confirm);
  const setConfirm = useAppStore((s) => s.setConfirm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tracked, setTracked] = useState(req);

  // Reset stale busy/error state whenever a new confirmation is requested.
  if (req !== tracked) {
    setTracked(req);
    setBusy(false);
    setError(null);
  }

  if (!req) return null;

  const close = (): void => {
    if (busy) return;
    setConfirm(null);
    setError(null);
  };

  const run = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await req.onConfirm();
      setBusy(false);
      setConfirm(null);
    } catch (err) {
      setBusy(false);
      setError(errorMessage(err));
    }
  };

  return (
    <Modal
      title={req.title}
      icon={<TriangleAlert size={17} className={req.danger ? 'text-danger' : 'text-warn'} />}
      width={460}
      onClose={close}
      dismissable={!busy}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy} data-autofocus={req.focusCancel || undefined}>
            {req.cancelLabel ?? 'Cancel'}
          </button>
          <button className={req.danger ? 'btn btn-danger' : 'btn btn-primary'} onClick={() => void run()} disabled={busy} data-autofocus={!req.focusCancel || undefined}>
            {busy ? 'Working…' : (req.confirmLabel ?? 'Confirm')}
          </button>
        </>
      }
    >
      <p className="dialog-text">{req.message}</p>
      {req.detail && <p className="dialog-detail">{req.detail}</p>}
      {error && <div className="inline-error">{error}</div>}
    </Modal>
  );
}
