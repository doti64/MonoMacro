/** Settings for what macros may reach: folders and sites. */
import { useState } from 'react';
import { FolderPlus, FolderLock, Globe, Plus, X } from 'lucide-react';
import { siteError, type FolderAccess } from '@shared/api';
import { toast, useAppStore } from '../../stores/appStore';
import { cx } from '../../utils/format';

const LEVELS: Array<[FolderAccess, string]> = [
  ['read', 'Read only'],
  ['write', 'Read and add files'],
  ['full', 'Full: also replace, move, delete']
];

export function AccessSettings() {
  const folders = useAppStore((s) => s.settings.allowedFolders);
  const sites = useAppStore((s) => s.settings.allowedSites);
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

  const addSite = (): void => {
    const name = site.trim().toLowerCase();
    if (!name || siteError(name)) return;
    if (!sites.includes(name)) void updateSettings({ allowedSites: [...sites, name] });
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
        {folders.length === 0 && <p className="settings-note">Macros cannot use any files yet. Add the folders that file steps may use.</p>}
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
        {sites.map((name) => (
          <div key={name} className="settings-row access-row">
            <div className="settings-row-text">
              <div className="settings-row-desc mono-path">{name === '*' ? '* (all sites and devices in your network)' : name}</div>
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
          Macros can only connect to these sites. Use <code>*.example.com</code> for all subdomains, <code>localhost:8080</code> for another port and <code>*</code> for everything.
        </p>
      </section>
    </>
  );
}
