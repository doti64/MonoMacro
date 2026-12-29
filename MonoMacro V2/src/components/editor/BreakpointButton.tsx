import { useDebugStore } from '../../stores/debugStore';
import { cx } from '../../utils/format';

/** Square breakpoint marker shown on timeline cards and canvas nodes. */
export function BreakpointButton({ nodeId, active }: { nodeId: string; active: boolean }) {
  const muted = useDebugStore((s) => s.muted);
  const toggle = useDebugStore((s) => s.toggle);
  return (
    <button
      type="button"
      className={cx('bp-toggle', active && 'is-set', active && muted && 'is-muted')}
      title={active ? `Remove breakpoint (B)${muted ? ' — breakpoints are currently ignored' : ''}` : 'Set breakpoint — runs from the editor pause before this step (B)'}
      aria-label={active ? 'Remove breakpoint' : 'Set breakpoint'}
      aria-pressed={active}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        toggle([nodeId]);
      }}
    >
      <span className="bp-mark" />
    </button>
  );
}
