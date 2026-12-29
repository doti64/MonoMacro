/** Settings for what macros may reach: folders and sites. */
import { useState } from 'react';
import { FolderPlus, FolderLock, Globe, Plus, X } from 'lucide-react';
import { siteError, type FolderAccess } from '@shared/api';
import { toast, useAppStore } from '../../stores/appStore';
import { cx } from '../../utils/format';
import { Switch } from '../common/Switch';

const LEVELS: Array<[FolderAccess, string]> = [
  ['read', 'Read only'],
  ['write', 'Read and add files'],
  ['full', 'Full: also replace, move, delete']
];

export function AccessSettings() {
  const allFiles = useAppStore((s) => s.settings.allowAllFiles);
  const folders = useAppStore((s) => s.settings.allowedFolders);
  const sites = useAppStore((s) => s.settings.allowedSites);
  const allSites = sites.includes('*');
  const setConfirm = useAppStore((s) => s.setConfirm);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [site, setSite] = useState('');
  const problem = site.trim() ? siteError(site) : null;

  const addFolder = async (): Promise<void> => {
    try {
      const path = await window.monomacro.files.pickFolder();
      if (!path) return;
      if (folders.some((f) => f.path.toLowerCase() === path.toLowerCase())) toast('info', 'This folder is already in the list', path);
      else await updateSettings({ allowedFolders: [...folders, { path, access: 'read' }] });
    } catch (err) {
      toast('error', 'Could not choose a folder', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleFiles = (on: boolean): void => {
    if (!on) return void updateSettings({ allowAllFiles: false });
    setConfirm({
      title: 'Allow access to all files?',
      message: 'This option gives every macro full access to your files, including imported macros. Are you sure?',
      detail: 'A faulty or malicious macro could read, change or permanently delete anything you can, on all drives and network folders. Allowing single folders is safer.',
      confirmLabel: 'Allow all files',
      danger: true,
      focusCancel: true,
      onConfirm: () => updateSettings({ allowAllFiles: true })
    });
  };

  const toggleSites = (on: boolean): void => {
    if (!on) return void updateSettings({ allowedSites: sites.filter((s) => s !== '*') });
    setConfirm({
      title: 'Allow access to all networks?',
      message: 'This option gives every macro full access to your network, including imported macros. Are you sure?',
      detail: 'A faulty or malicious macro could send your data to any website, download anything and reach other devices in your network, such as your router. Allowing single sites is safer.',
      confirmLabel: 'Allow all networks',
      danger: true,
      focusCancel: true,
      // First, because long lists are cut off at the end.
      onConfirm: () => updateSettings({ allowedSites: ['*', ...sites] })
    });
  };

  const addSite = (): void => {
    const name = site.trim().toLowerCase();
    if (!name || siteError(name)) return;
    if (name === '*') {
      if (!allSites) toggleSites(true);
    } else if (!sites.includes(name)) void updateSettings({ allowedSites: [...sites, name] });
    setSite('');
  };

  return (
    <>
      <section className="settings-section">
        <div className="settings-head">
          <FolderLock size={14} />
          <span>File access</span>
          <button className="btn btn-sm settings-refresh" onClick={() => void addFolder()}>
            <FolderPlus size={12} />
            Add folder…
          </button>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-title">Allow all files</div>
            <div className={cx('settings-row-desc', allFiles && 'text-danger')}>
              {allFiles ? 'Every macro can read, change and delete all your files. The list below has no effect.' : 'Dangerous. Gives every macro full access to all drives and folders.'}
            </div>
          </div>
          <Switch checked={allFiles} onChange={toggleFiles} label="Allow all files" />
        </div>
        {!allFiles && folders.length === 0 && <p className="settings-note">Macros cannot use any files yet. Add the folders that file steps may use.</p>}
        {folders.map((folder) => (
          <div key={folder.path} className="settings-row access-row">
            <div className="settings-row-text">
              <div className="settings-row-desc mono-path">{folder.path}</div>
            </div>
            <select
              className="select"
              value={folder.access}
              aria-label={`Access to ${folder.path}`}
              onChange={(e) => void updateSettings({ allowedFolders: folders.map((f) => (f === folder ? { ...f, access: e.target.value as FolderAccess } : f)) })}
            >
              {LEVELS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <button className="btn btn-sm" aria-label={`Remove ${folder.path}`} title="Remove from the list" onClick={() => void updateSettings({ allowedFolders: folders.filter((f) => f !== folder) })}>
              <X size={12} />
            </button>
          </div>
        ))}
        <p className="settings-note">
          Applies to all macros on this computer, including their subfolders, from the next run on. Imported macros cannot change this list. If one folder is inside another, the inner one decides.
        </p>
      </section>

      <section className="settings-section">
        <div className="settings-head">
          <Globe size={14} />
          <span>Network access</span>
        </div>
        <div className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-title">Allow all networks</div>
            <div className={cx('settings-row-desc', allSites && 'text-danger')}>
              {allSites ? 'Every macro can connect to all websites and devices in your network. The list below has no effect.' : 'Dangerous. Lets every macro connect to all websites and devices in your network.'}
            </div>
          </div>
          <Switch checked={allSites} onChange={toggleSites} label="Allow all networks" />
        </div>
        {sites.filter((s) => s !== '*').map((name) => (
          <div key={name} className="settings-row access-row">
            <div className="settings-row-text">
              <div className="settings-row-desc mono-path">{name}</div>
            </div>
            <button className="btn btn-sm" aria-label={`Remove ${name}`} title="Remove from the list" onClick={() => void updateSettings({ allowedSites: sites.filter((s) => s !== name) })}>
              <X size={12} />
            </button>
          </div>
        ))}
        <div className="settings-row access-row">
          <input
            className={cx('input', problem && 'input-invalid')}
            type="text"
            value={site}
            maxLength={260}
            placeholder="example.com"
            aria-label="Site to allow"
            spellCheck={false}
            onChange={(e) => setSite(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addSite()}
          />
          <button className="btn btn-sm" disabled={!site.trim() || problem !== null} onClick={addSite}>
            <Plus size={12} />
            Allow site
          </button>
        </div>
        {problem && <div className="field-help field-error">{problem}</div>}
        <p className="settings-note">
          Unless all networks are allowed, macros can only connect to these sites. Use <code>*.example.com</code> for all subdomains and <code>localhost:8080</code> for another port.
        </p>
      </section>
    </>
  );
}
