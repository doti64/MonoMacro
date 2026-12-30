import type { MouseEvent } from 'react';
import { Check, CirclePlay, MoreHorizontal, Star, Timer, Layers } from 'lucide-react';
import { countSteps } from '@core/project';
import type { Macro } from '@core/types';
import { estimateLabel } from '@core/validate';
import { cx, fullDate, relativeTime } from '../../utils/format';
import { MacroGlyph } from '../../utils/icons';
import { MenuButton, type MenuItem } from '../common/MenuButton';

interface MacroCardProps {
  macro: Macro;
  folderName: string | null;
  listView: boolean;
  bulkSelected: boolean;
  running: boolean;
  menuItems: MenuItem[];
  onOpen: () => void;
  onToggleSelect: () => void;
  onToggleFavorite: () => void;
  onRunDry: () => void;
}

const STATUS_LABEL: Record<string, string> = { success: 'Last run succeeded', error: 'Last run failed', stopped: 'Last run stopped' };

export function MacroCard({ macro, folderName, listView, bulkSelected, running, menuItems, onOpen, onToggleSelect, onToggleFavorite, onRunDry }: MacroCardProps) {
  const lastStatus = macro.stats.lastRunStatus;
  const stop = (e: MouseEvent): void => e.stopPropagation();

  return (
    <article
      className={cx('macro-card', listView && 'macro-card-list', bulkSelected && 'bulk-selected', running && 'running')}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) onOpen();
      }}
      tabIndex={0}
      role="button"
      aria-label={`Open macro ${macro.name}`}
      data-macro-id={macro.id}
    >
      <button
        className={cx('card-check', bulkSelected && 'checked')}
        onClick={(e) => {
          stop(e);
          onToggleSelect();
        }}
        title={bulkSelected ? 'Deselect' : 'Select for bulk actions'}
        aria-label={bulkSelected ? 'Deselect macro' : 'Select macro'}
      >
        {bulkSelected && <Check size={12} strokeWidth={3} />}
      </button>

      <div className="card-icon" style={{ color: macro.iconColor, background: `${macro.iconColor}16`, borderColor: `${macro.iconColor}40` }}>
        <MacroGlyph icon={macro.icon} size={19} color={macro.iconColor} />
      </div>

      <div className="card-heading">
        <h3 className="card-title" title={macro.name}>
          {macro.name}
        </h3>
        <div className="card-meta">
          <span>{folderName ?? 'Unfiled'}</span>
          <span className="meta-dot">·</span>
          <span title={`Last modified ${fullDate(macro.updatedAt)}`}>edited {relativeTime(macro.updatedAt)}</span>
          {lastStatus && (
            <>
              <span className="meta-dot">·</span>
              <span className={cx('run-dot', `run-dot-${lastStatus}`)} title={`${STATUS_LABEL[lastStatus]} ${relativeTime(macro.stats.lastRunAt)} (${macro.stats.runs} run${macro.stats.runs === 1 ? '' : 's'})`} />
              <span title={fullDate(macro.stats.lastRunAt)}>{lastStatus}</span>
            </>
          )}
        </div>
      </div>

      <button
        className={cx('icon-btn card-star', macro.favorite && 'is-favorite')}
        onClick={(e) => {
          stop(e);
          onToggleFavorite();
        }}
        title={macro.favorite ? 'Remove from favorites' : 'Add to favorites'}
        aria-label={macro.favorite ? 'Remove from favorites' : 'Add to favorites'}
      >
        <Star size={15} fill={macro.favorite ? 'currentColor' : 'none'} />
      </button>

      <p className={cx('card-desc', !macro.description && 'card-desc-empty')}>{macro.description || 'No description yet — open the macro to add steps and notes.'}</p>

      <div className="card-tags">
        {macro.tags.slice(0, 4).map((t) => (
          <span key={t} className="tag-chip tag-chip-static">
            #{t}
          </span>
        ))}
        {macro.tags.length > 4 && <span className="tag-more">+{macro.tags.length - 4}</span>}
      </div>

      <div className="card-foot">
        <div className="card-stats">
          <span title="Number of steps (including nested branches and all scripts)">
            <Layers size={12} />
            {countSteps(macro)} step{countSteps(macro) === 1 ? '' : 's'}
          </span>
          <span title="Estimated run time">
            <Timer size={12} />
            {estimateLabel(macro)}
          </span>
          {macro.settings.repeat === 0 ? <span className="card-loop-flag">∞ repeat</span> : macro.settings.repeat > 1 ? <span className="card-loop-flag">×{macro.settings.repeat}</span> : null}
        </div>
        <div className="card-actions">
          <button
            className="btn btn-sm card-run"
            onClick={(e) => {
              stop(e);
              onRunDry();
            }}
            title="Dry run — simulates input without touching your mouse or keyboard"
          >
            <CirclePlay size={13} />
            Dry run
          </button>
          <MenuButton items={menuItems} className="icon-btn card-more" title="More actions" trigger={<MoreHorizontal size={15} />} menuWidth={190} />
        </div>
      </div>
    </article>
  );
}
