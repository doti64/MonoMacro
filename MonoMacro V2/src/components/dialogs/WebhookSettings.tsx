/** Settings for Discord webhooks. An address that was saved never comes back here. */
import { useState } from 'react';
import { Plus, Webhook, X } from 'lucide-react';
import { toast, useAppStore } from '../../stores/appStore';

export function WebhookSettings() {
  const webhooks = useAppStore((s) => s.webhooks);
  const refresh = useAppStore((s) => s.refreshWebhooks);
  const setConfirm = useAppStore((s) => s.setConfirm);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const known = webhooks.some((w) => w.name.toLowerCase() === name.trim().toLowerCase());
  const ready = name.trim() !== '' && address.trim() !== '';

  const run = async (title: string, job: () => Promise<unknown>): Promise<boolean> => {
    try {
      await job();
      await refresh();
      return true;
    } catch (err) {
      toast('error', title, err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const save = async (): Promise<void> => {
    if (!ready) return;
    const saved = await run('Could not save the webhook', () => window.monomacro.webhooks.save(name, address));
    if (!saved) return;
    setName('');
    setAddress('');
  };

  return (
    <section className="settings-section">
      <div className="settings-head">
        <Webhook size={14} />
        <span>Discord webhooks</span>
      </div>
      {webhooks.map((hook) => (
        <div key={hook.id} className="settings-row access-row">
          <div className="settings-row-text">
            <div className="settings-row-desc">{hook.name}</div>
          </div>
          <button
            className="btn btn-sm"
            aria-label={`Remove ${hook.name}`}
            title="Remove from this computer"
            onClick={() =>
              setConfirm({
                title: `Remove "${hook.name}"?`,
                message: 'Steps that use this webhook stop working. MonoMacro cannot show its address again.',
                confirmLabel: 'Remove',
                danger: true,
                onConfirm: async () => {
                  await run('Could not remove the webhook', () => window.monomacro.webhooks.remove(hook.id));
                }
              })
            }
          >
            <X size={12} />
          </button>
        </div>
      ))}
      <div className="settings-row access-row">
        <input className="input" type="text" value={name} maxLength={60} placeholder="Name" aria-label="Webhook name" spellCheck={false} onChange={(e) => setName(e.target.value)} />
        <input
          className="input"
          type="password"
          autoComplete="off"
          value={address}
          maxLength={500}
          placeholder="Webhook URL"
          aria-label="Webhook URL"
          spellCheck={false}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void save()}
        />
        <button className="btn btn-sm" disabled={!ready} onClick={() => void save()}>
          <Plus size={12} />
          {known ? 'Replace' : 'Add'}
        </button>
      </div>
      <p className="settings-note">
        Create one in Discord under Channel settings &gt; Integrations &gt; Webhooks. The address is encrypted for your Windows account and is never shown again, logged or saved in macros. To change it, add it again with the same name.
      </p>
    </section>
  );
}
