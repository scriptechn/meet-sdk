import type { ReactNode } from 'react';
import { useThemeMode } from './branding.js';
import { MoonIcon, SunIcon } from './icons.js';

/** Swaps the whole white-label theme live, including in the middle of a call. */
export function ThemeToggle(): ReactNode {
  const { mode, setMode } = useThemeMode();
  const isDark = mode === 'dark';
  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';
  return (
    <button
      type="button"
      className="meet-icon-btn"
      aria-label={label}
      title={label}
      data-action="toggle-theme"
      onClick={() => setMode(isDark ? 'light' : 'dark')}
    >
      {isDark ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}
