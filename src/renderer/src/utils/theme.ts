/** Theme + accent colour application (CSS custom properties on <html>). */
import type { AppSettings } from '@shared/api';
import { inkOn } from './format';

export function applyTheme(settings: Pick<AppSettings, 'theme' | 'accent'>): void {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.style.setProperty('--accent', settings.accent);
  root.style.setProperty('--accent-ink', inkOn(settings.accent));
  root.style.colorScheme = settings.theme;
}
