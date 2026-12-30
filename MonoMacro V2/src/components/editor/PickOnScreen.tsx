/** Button that lets the user click a pixel anywhere on the screen. */
import { useState } from 'react';
import { Pipette } from 'lucide-react';
import type { PickedPixel } from '@shared/api';
import { toast } from '../../stores/appStore';

export function PickOnScreen({ label, title, onPick }: { label?: string; title: string; onPick: (pixel: PickedPixel) => void }) {
  const [busy, setBusy] = useState(false);
  const pick = async (): Promise<void> => {
    setBusy(true);
    try {
      const pixel = await window.monomacro.screen.pick();
      if (pixel) onPick(pixel);
    } catch (err) {
      toast('error', 'Could not pick on screen', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="btn btn-sm pick-btn" disabled={busy} title={title} aria-label={label ? undefined : title} onClick={() => void pick()}>
      <Pipette size={13} />
      {label}
    </button>
  );
}
