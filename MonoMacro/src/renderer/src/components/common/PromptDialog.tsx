import { useState, type FormEvent } from 'react';
import { Pencil } from 'lucide-react';
import { errorMessage, useAppStore } from '../../stores/appStore';
import { Modal } from './Modal';

export function PromptDialog() {
  const req = useAppStore((s) => s.prompt);
  const setPrompt = useAppStore((s) => s.setPrompt);
  const [value, setValue] = useState(req?.initial ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tracked, setTracked] = useState(req);

  // The dialog stays mounted between requests, so reset its local state
  // synchronously when a new prompt is opened (otherwise the previous draft
  // lingers and the autofocus text selection misses the initial value).
  if (req !== tracked) {
    setTracked(req);
    setValue(req?.initial ?? '');
    setError(null);
    setBusy(false);
  }

  if (!req) return null;

  const close = (): void => {
    if (busy) return;
    setPrompt(null);
  };

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    const clean = req.maxLength ? value.slice(0, req.maxLength) : value;
    const problem = req.validate?.(clean) ?? null;
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await req.onSubmit(clean);
      setBusy(false);
      setPrompt(null);
    } catch (err) {
      setBusy(false);
      setError(errorMessage(err));
    }
  };

  return (
    <Modal
      title={req.title}
      icon={<Pencil size={16} />}
      width={440}
      onClose={close}
      dismissable={!busy}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy} type="button">
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => void submit()} disabled={busy} type="button">
            {busy ? 'Working…' : (req.confirmLabel ?? 'Save')}
          </button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} className="form-stack">
        {req.message && <p className="dialog-text">{req.message}</p>}
        <label className="field">
          {req.label && <span className="field-label">{req.label}</span>}
          <input
            className="input"
            type="text"
            value={value}
            maxLength={req.maxLength}
            placeholder={req.placeholder}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
            data-autofocus
          />
        </label>
        {error && <div className="inline-error">{error}</div>}
      </form>
    </Modal>
  );
}
