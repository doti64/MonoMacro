/** Suggests names while a tag such as `${Time}` is being typed. */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TAGS, applySuggestion, completeTag, type TagCompletion, type TagSuggestion } from '@core/tags';
import type { ScopedVariable } from '@core/project';
import { cx } from '../../utils/format';

const GAP = 4;

function hint({ name, kind, about }: TagSuggestion, macro: string): string {
  return kind === 'tag' ? (TAGS.find((t) => t.name === name)?.example(new Date(), macro) ?? '') : kind === 'variable' ? about : '';
}

interface Options {
  field: React.RefObject<(HTMLInputElement & HTMLTextAreaElement) | null>;
  scope: ScopedVariable[];
  macro: string;
  /** Stores the new text. False if it is too long. */
  replace: (text: string, cursor: number) => boolean;
}

/** `props` belong to the text field, `menu` anywhere next to it. */
export function useTagSuggestions({ field, scope, macro, replace }: Options) {
  const [open, setOpen] = useState<TagCompletion | null>(null);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: 0, left: 0, width: 0 });
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  const update = (text: string, cursor: number): void => {
    const variables = scope.filter((v) => v.def.type !== 'image').map((v): TagSuggestion => ({ name: v.def.name, kind: 'variable', about: `${v.scope} ${v.def.type}` }));
    setOpen(completeTag(text, cursor, variables, new Set(scope.map((v) => v.def.name))));
    setActive(0);
  };

  const accept = (suggestion: TagSuggestion): void => {
    const el = field.current;
    if (!open || !el) return;
    const next = applySuggestion(el.value, open, suggestion);
    if (!replace(next.text, next.cursor)) return;
    // The brackets of a function are empty now, so go on with what fits in there.
    if (suggestion.kind === 'function') update(next.text, next.cursor);
    else setOpen(null);
  };

  useLayoutEffect(() => {
    const el = field.current;
    if (!open || !el || !menu.current) return;
    const rect = el.getBoundingClientRect();
    const height = menu.current.offsetHeight;
    const below = rect.bottom + GAP;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, rect.top - GAP - height);
    setPos({ top, left: rect.left, width: rect.width });
  }, [open, field]);

  useEffect(() => {
    menu.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  useEffect(() => {
    if (!open) return;
    const close = (): void => setOpen(null);
    const onScroll = (e: Event): void => {
      const target = e.target as Node;
      if (target !== field.current && !menu.current?.contains(target)) close();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open, field]);

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (!open || e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const count = open.suggestions.length;
    if (e.key === 'ArrowDown') setActive((active + 1) % count);
    else if (e.key === 'ArrowUp') setActive((active + count - 1) % count);
    else if (e.key === 'Enter' || e.key === 'Tab') accept(open.suggestions[active]);
    else if (e.key === 'Escape') setOpen(null);
    else {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') setOpen(null);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return {
    props: {
      onKeyDown,
      onPointerDown: () => setOpen(null),
      'aria-autocomplete': 'list' as const,
      'aria-controls': open ? id : undefined,
      'aria-activedescendant': open ? `${id}-${active}` : undefined
    },
    update,
    close: () => setOpen(null),
    menu:
      open &&
      createPortal(
        <div ref={menu} id={id} className="menu tag-menu" role="listbox" aria-label="Suggestions" style={pos}>
          {open.suggestions.map((s, i) => (
            <button
              key={`${s.kind} ${s.name}`}
              id={`${id}-${i}`}
              type="button"
              role="option"
              aria-selected={i === active}
              tabIndex={-1}
              className={cx('menu-item', i === active && 'active')}
              title={s.kind === 'variable' ? `Value of this ${s.about} variable` : s.about}
              // Keep the focus in the field.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => accept(s)}
            >
              <span className={`tag-kind tag-kind-${s.kind}`}>{s.kind === 'function' ? s.about : s.name}</span>
              <span className="menu-item-hint">{hint(s, macro)}</span>
            </button>
          ))}
        </div>,
        document.body
      )
  };
}
