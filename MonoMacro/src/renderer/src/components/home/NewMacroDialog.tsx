import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, FolderClosed, Plus, Star, X } from 'lucide-react';
import { TEMPLATES, type TemplateId } from '@core/factory';
import { MACRO_COLORS, MACRO_ICONS } from '@core/icons';
import { normalizeTag } from '@core/util';
import type { Macro } from '@core/types';
import { errorMessage, toast, useAppStore } from '../../stores/appStore';
import { ActionGlyph, MacroGlyph } from '../../utils/icons';
import { cx } from '../../utils/format';
import { Modal } from '../common/Modal';

const TEMPLATE_ICONS: Record<TemplateId, string> = {
  empty: 'note',
  autoclicker: 'mouse-click',
  lootgrabber: 'if',
  afk: 'loop'
};

export function NewMacroDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (macro: Macro) => void }) {
  const folders = useAppStore((s) => s.folders);
  const createMacro = useAppStore((s) => s.createMacro);

  const [template, setTemplate] = useState<TemplateId>('empty');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState('terminal');
  const [iconColor, setIconColor] = useState(MACRO_COLORS[0]);
  const [folderId, setFolderId] = useState<string>('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [favorite, setFavorite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const addTag = (raw: string): void => {
    const t = normalizeTag(raw);
    if (!t) return;
    if (tags.includes(t)) {
      setTagInput('');
      return;
    }
    if (tags.length >= 12) {
      setError('A macro can have at most 12 tags.');
      return;
    }
    setTags([...tags, t]);
    setTagInput('');
    setError(null);
  };

  const onTagKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(tagInput);
    } else if (e.key === 'Backspace' && tagInput === '' && tags.length > 0) {
      setTags(tags.slice(0, -1));
    }
  };

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Give your macro a name.');
      return;
    }
    // Include whatever is still typed in the tag box.
    let finalTags = tags;
    if (tagInput.trim()) {
      const t = normalizeTag(tagInput);
      if (t && !finalTags.includes(t) && finalTags.length < 12) finalTags = [...finalTags, t];
    }
    setBusy(true);
    setError(null);
    try {
      const macro = await createMacro({
        name: cleanName,
        description: description.trim(),
        icon,
        iconColor,
        tags: finalTags,
        folderId: folderId || null,
        favorite,
        template
      });
      if (!macro) return;
      toast('success', 'Macro created', `"${macro.name}" is ready to edit.`);
      onCreated(macro);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const selectedTemplate = TEMPLATES.find((t) => t.id === template);

  return (
    <Modal
      title="New macro"
      subtitle="Pick a starting point, then fine-tune everything in the editor."
      icon={<Plus size={17} />}
      width={680}
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Creating…' : 'Create macro'}
          </button>
        </>
      }
    >
      <form className="new-macro" onSubmit={(e) => void submit(e)}>
        <div className="form-section">
          <div className="section-label">Template</div>
          <div className="template-grid">
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                type="button"
                className={cx('template-tile', template === t.id && 'selected')}
                onClick={() => setTemplate(t.id)}
              >
                <span className="template-tile-icon">
                  <ActionGlyph icon={TEMPLATE_ICONS[t.id]} size={16} />
                </span>
                <span className="template-tile-text">
                  <span className="template-tile-title">{t.title}</span>
                  <span className="template-tile-desc">{t.description}</span>
                </span>
                {template === t.id && <Check size={14} className="template-check" />}
              </button>
            ))}
          </div>
        </div>

        <div className="form-section">
          <div className="section-label">Details</div>
          <div className="form-row">
            <label className="field" style={{ flex: 1.4 }}>
              <span className="field-label">
                Name <span className="req">*</span>
              </span>
              <input
                className="input"
                type="text"
                value={name}
                maxLength={80}
                placeholder="e.g. Daily reward collector"
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError(null);
                }}
                data-autofocus
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="field-label">Folder</span>
              <select className="select" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
                <option value="">Unfiled</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span className="field-label">Description</span>
            <textarea
              className="textarea"
              rows={2}
              value={description}
              maxLength={500}
              placeholder="What does this macro do? (optional)"
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Tags</span>
            <div className="tag-input" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.focus()}>
              {tags.map((t) => (
                <span key={t} className="tag-chip">
                  #{t}
                  <button
                    type="button"
                    aria-label={`Remove tag ${t}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setTags(tags.filter((x) => x !== t));
                    }}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
              <input
                type="text"
                value={tagInput}
                maxLength={24}
                placeholder={tags.length === 0 ? 'Type a tag and press Enter (optional)' : 'Add tag…'}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={onTagKey}
                onBlur={() => tagInput.trim() && addTag(tagInput)}
              />
            </div>
          </label>
        </div>

        <div className="form-section">
          <div className="section-label">Identity</div>
          <div className="identity-row">
            <div className="identity-preview" style={{ borderColor: `${iconColor}55`, background: `${iconColor}14` }}>
              <MacroGlyph icon={icon} size={24} color={iconColor} />
            </div>
            <div className="identity-controls">
              <div className="icon-grid">
                {MACRO_ICONS.map((ic) => (
                  <button
                    key={ic.id}
                    type="button"
                    title={ic.label}
                    className={cx('icon-pick', icon === ic.id && 'selected')}
                    style={icon === ic.id ? { borderColor: iconColor, color: iconColor, background: `${iconColor}18` } : undefined}
                    onClick={() => setIcon(ic.id)}
                  >
                    <MacroGlyph icon={ic.id} size={15} color={icon === ic.id ? iconColor : undefined} />
                  </button>
                ))}
              </div>
              <div className="identity-bottom">
                <div className="color-row">
                  {MACRO_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      title={c}
                      className={cx('color-swatch', iconColor === c && 'selected')}
                      style={{ background: c, color: '#0a0d12' }}
                      onClick={() => setIconColor(c)}
                    >
                      {iconColor === c && <Check size={11} strokeWidth={3} />}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={cx('favorite-toggle', favorite && 'active')}
                  onClick={() => setFavorite((v) => !v)}
                  title="Pin to Favorites"
                >
                  <Star size={13} fill={favorite ? 'currentColor' : 'none'} />
                  {favorite ? 'In favorites' : 'Add to favorites'}
                </button>
              </div>
            </div>
          </div>
        </div>

        {selectedTemplate && (
          <div className="hint-line">
            <FolderClosed size={12} />
            <span>
              <strong>{selectedTemplate.title}:</strong> {selectedTemplate.description}
            </span>
          </div>
        )}
        {error && <div className="inline-error">{error}</div>}
      </form>
    </Modal>
  );
}
