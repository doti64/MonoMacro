import { Check, Copy, FolderCog, HardDrive, Moon, Palette, RefreshCw, SlidersHorizontal, Sun, Workflow } from 'lucide-react';
import { ACCENT_PRESETS } from '@shared/api';
import { toast, useAppStore } from '../../stores/appStore';
import { cx } from '../../utils/format';
import { Modal } from '../common/Modal';
import { AccessSettings } from './AccessSettings';
import { WebhookSettings } from './WebhookSettings';

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} className={cx('switch', checked && 'on')} onClick={() => onChange(!checked)}>
    <span className="switch-thumb" />
  </button>;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

export function SettingsDialog() {
  const settings = useAppStore((s) => s.settings);
  const info = useAppStore((s) => s.info);
  const backend = useAppStore((s) => s.backend);
  const backendLoading = useAppStore((s) => s.backendLoading);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const refreshBackend = useAppStore((s) => s.refreshBackend);
  const openSettings = useAppStore((s) => s.openSettings);

  const close = (): void => openSettings(false);

  const copyDataDir = async (): Promise<void> => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.dataDir);
      toast('success', 'Path copied', info.dataDir);
    } catch {
      toast('warn', 'Could not copy automatically', 'Select the path and copy it manually.');
    }
  };

  return (
    <Modal
      title="Settings"
      subtitle="Appearance, canvas behaviour, access for macros and Windows backend status."
      icon={<SlidersHorizontal size={16} />}
      width={660}
      onClose={close}
      footer={
        <button className="btn btn-primary" onClick={close}>
          Done
        </button>
      }
    >
      <div className="settings">
        <section className="settings-section">
          <div className="settings-head">
            <Palette size={14} />
            <span>Appearance</span>
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Theme</div>
              <div className="settings-row-desc">Dark is easier on the eyes at night; light works better in bright rooms.</div>
            </div>
            <div className="segmented">
              <button className={cx(settings.theme === 'dark' && 'active')} onClick={() => void updateSettings({ theme: 'dark' })}>
                <Moon size={13} />
                Dark
              </button>
              <button className={cx(settings.theme === 'light' && 'active')} onClick={() => void updateSettings({ theme: 'light' })}>
                <Sun size={13} />
                Light
              </button>
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Accent colour</div>
              <div className="settings-row-desc">Used for highlights, primary buttons, selection and running steps.</div>
            </div>
            <div className="accent-picker">
              {ACCENT_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={cx('color-swatch', settings.accent.toLowerCase() === c.toLowerCase() && 'selected')}
                  style={{ background: c, color: '#08110d' }}
                  title={c}
                  onClick={() => void updateSettings({ accent: c })}
                >
                  {settings.accent.toLowerCase() === c.toLowerCase() && <Check size={11} strokeWidth={3} />}
                </button>
              ))}
              <label className="accent-custom" title="Custom accent colour">
                <input
                  type="color"
                  value={HEX.test(settings.accent) ? settings.accent : '#2ee6a6'}
                  onChange={(e) => void updateSettings({ accent: e.target.value.toLowerCase() })}
                />
                <span>{settings.accent.toUpperCase()}</span>
              </label>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="settings-head">
            <Workflow size={14} />
            <span>Advanced canvas</span>
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Grid size</div>
              <div className="settings-row-desc">Spacing of the snapping grid, in world pixels.</div>
            </div>
            <div className="input-unit">
              <input
                className="input input-sm"
                type="number"
                min={8}
                max={100}
                step={4}
                value={settings.gridSize}
                onChange={(e) => {
                  const n = Math.round(Number(e.target.value));
                  if (Number.isFinite(n)) void updateSettings({ gridSize: Math.min(100, Math.max(8, n)) });
                }}
              />
              <span>px</span>
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Snap nodes to grid</div>
              <div className="settings-row-desc">Align dragged nodes to the grid for tidy diagrams.</div>
            </div>
            <Switch checked={settings.snapToGrid} onChange={(v) => void updateSettings({ snapToGrid: v })} label="Snap nodes to grid" />
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Show grid background</div>
              <div className="settings-row-desc">Draw a dotted grid behind the nodes.</div>
            </div>
            <Switch checked={settings.showGrid} onChange={(v) => void updateSettings({ showGrid: v })} label="Show grid background" />
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Show minimap</div>
              <div className="settings-row-desc">Overview of all nodes and the visible area in the corner of the canvas.</div>
            </div>
            <Switch checked={settings.showMinimap} onChange={(v) => void updateSettings({ showMinimap: v })} label="Show minimap" />
          </div>
        </section>

        <section className="settings-section">
          <div className="settings-head">
            <HardDrive size={14} />
            <span>Safety</span>
          </div>
          <div className="settings-row">
            <div className="settings-row-text">
              <div className="settings-row-title">Confirm before deleting</div>
              <div className="settings-row-desc">Ask for confirmation before removing macros, steps, groups or folders. Bulk deletions always ask.</div>
            </div>
            <Switch checked={settings.confirmDelete} onChange={(v) => void updateSettings({ confirmDelete: v })} label="Confirm before deleting" />
          </div>
        </section>

        <AccessSettings />
        <WebhookSettings />

        <section className="settings-section">
          <div className="settings-head">
            <FolderCog size={14} />
            <span>Windows backend</span>
            <button className="btn btn-sm settings-refresh" onClick={() => void refreshBackend(true)} disabled={backendLoading}>
              <RefreshCw size={12} className={backendLoading ? 'spin' : undefined} />
              {backendLoading ? 'Checking…' : 'Re-check'}
            </button>
          </div>
          {(['input', 'screen', 'recorder'] as const).map((key) => (
            <div key={key} className="backend-detail">
              <span className={cx('dot', !backend ? 'dot-warn' : backend[key].ok ? 'dot-ok' : 'dot-err')} />
              <div>
                <div className="backend-detail-title">
                  {key === 'input' ? 'Mouse & keyboard input (SendInput)' : key === 'screen' ? 'Screen pixel reader (GDI)' : 'Global input recorder (low-level hooks)'}
                </div>
                <div className="backend-detail-desc">{backend ? backend[key].detail : 'Checking…'}</div>
              </div>
            </div>
          ))}
          <p className="settings-note">
            Input, screen and hooks use the Windows API directly. Dry runs never send real input, but pixel conditions still read the real screen. During live runs the computer is kept awake.
          </p>
        </section>

        {info && (
          <section className="settings-section">
            <div className="settings-head">
              <HardDrive size={14} />
              <span>Storage & about</span>
            </div>
            <div className="settings-row">
              <div className="settings-row-text" style={{ minWidth: 0 }}>
                <div className="settings-row-title">Data folder</div>
                <div className="settings-row-desc mono-path">{info.dataDir}</div>
              </div>
              <button className="btn btn-sm" onClick={() => void copyDataDir()}>
                <Copy size={12} />
                Copy path
              </button>
            </div>
            <div className="about-grid">
              <div>
                <span>Version</span>
                <strong>{info.name} {info.version}</strong>
              </div>
              <div>
                <span>Tauri</span>
                <strong>{info.tauri}</strong>
              </div>
              <div>
                <span>WebView2</span>
                <strong>{info.webview}</strong>
              </div>
              <div>
                <span>Rust</span>
                <strong>{info.rust}</strong>
              </div>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
