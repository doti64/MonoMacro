/** Settings for the optional memory module: its own switch and a list of approved applications. */
import { AppWindow, MemoryStick, X } from 'lucide-react';
import { fileName } from '@shared/api';
import { toast, useAppStore } from '../../stores/appStore';
import { Switch } from '../common/Switch';

export function MemorySettings() {
  const enabled = useAppStore((s) => s.settings.allowMemory);
  const apps = useAppStore((s) => s.settings.memoryApps);
  const setConfirm = useAppStore((s) => s.setConfirm);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const toggle = (on: boolean): void => {
    if (!on) return void updateSettings({ allowMemory: false });
    setConfirm({
      title: 'Turn on memory access?',
      message: 'Every macro, including imported ones, can then read the memory of the applications you approve.',
      detail: 'Memory can contain passwords, messages and other private data. Only approve applications without such data. Macros cannot change memory. Some online games forbid tools that read their memory and may ban your account.',
      confirmLabel: 'Turn on memory access',
      danger: true,
      focusCancel: true,
      onConfirm: () => updateSettings({ allowMemory: true })
    });
  };

  const add = async (): Promise<void> => {
    try {
      const path = await window.monomacro.files.pickApp();
      if (!path) return;
      if (apps.some((a) => a.toLowerCase() === path.toLowerCase())) {
        toast('info', 'This application is already approved', path);
        return;
      }
      setConfirm({
        title: `Approve ${fileName(path)}?`,
        message: `Macros can then read everything that ${fileName(path)} has in its memory while it is running.`,
        detail: path,
        confirmLabel: 'Approve application',
        focusCancel: true,
        onConfirm: () => updateSettings({ memoryApps: [...useAppStore.getState().settings.memoryApps, path] })
      });
    } catch (err) {
      toast('error', 'Could not choose an application', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="settings-section">
      <div className="settings-head">
        <MemoryStick size={14} />
        <span>Memory access</span>
        <button className="btn btn-sm settings-refresh" disabled={!enabled} onClick={() => void add()}>
          <AppWindow size={12} />
          Approve application…
        </button>
      </div>
      <div className="settings-row">
        <div className="settings-row-text">
          <div className="settings-row-title">Let macros read memory</div>
          <div className="settings-row-desc">Optional. Adds steps that read values from the applications below. Macros can never change memory.</div>
        </div>
        <Switch checked={enabled} onChange={toggle} label="Let macros read memory" />
      </div>
      {enabled && apps.length === 0 && <p className="settings-note">No application is approved yet. Choose the .exe file of the application.</p>}
      {apps.map((path) => (
        <div key={path} className="settings-row access-row">
          <div className="settings-row-text">
            <div className="settings-row-desc mono-path">{path}</div>
          </div>
          <button className="btn btn-sm" aria-label={`Remove ${path}`} title="Remove from the list" onClick={() => void updateSettings({ memoryApps: apps.filter((a) => a !== path) })}>
            <X size={12} />
          </button>
        </div>
      ))}
      {(enabled || apps.length > 0) && (
        <p className="settings-note">
          {enabled ? 'Applies to all macros from the next run on. A running macro keeps its access until you stop it. Imported macros cannot change this list.' : 'Memory access is off, so this list has no effect.'}
        </p>
      )}
    </section>
  );
}
