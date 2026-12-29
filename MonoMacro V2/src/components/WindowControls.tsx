/** Minimise, maximise and close, and moving the window by its title bar. */
import { useEffect, useState, type MouseEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';

const appWindow = getCurrentWindow();

/** Mouse-down handler of the title bar. */
export function dragWindow(e: MouseEvent): void {
  if (e.button !== 0 || (e.target as Element).closest('button, .status-chip, .brand-mark')) return;
  e.preventDefault();
  // The app has no native title bar; clicks on it should still leave input fields.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  void (e.detail === 2 ? appWindow.toggleMaximize() : appWindow.startDragging());
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const update = (): void => void appWindow.isMaximized().then(setMaximized, () => undefined);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return (
    <div className="window-controls">
      <button className="window-control" aria-label="Minimize" tabIndex={-1} onClick={() => void appWindow.minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor">
          <path d="M0 5.5h10" />
        </svg>
      </button>
      <button className="window-control" aria-label={maximized ? 'Restore' : 'Maximize'} tabIndex={-1} onClick={() => void appWindow.toggleMaximize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor">
          {maximized ? <path d="M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" /> : <rect x=".5" y=".5" width="9" height="9" rx="1" />}
        </svg>
      </button>
      <button className="window-control window-control-close" aria-label="Close" tabIndex={-1} onClick={() => void appWindow.close()}>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor">
          <path d="M.5.5l9 9M9.5.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
