import { useEffect, useState } from 'react';
import {
  getStoredTheme,
  getThemeState,
  setThemePreference,
  subscribeTheme,
  type ThemePreference,
} from './theme.ts';
import './theme-switcher.css';

const THEME_MODES: ReadonlyArray<{ value: ThemePreference; label: string; title: string }> = [
  { value: 'system', label: 'System', title: 'Follow system appearance' },
  { value: 'light', label: 'Light', title: 'Light theme' },
  { value: 'dark', label: 'Dark', title: 'Dark theme' },
];

export function ThemeSwitcher() {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    return getThemeState().preference ?? getStoredTheme();
  });

  useEffect(() => {
    setPreference(getStoredTheme());
    return subscribeTheme((nextPref) => {
      setPreference(nextPref);
    });
  }, []);

  return (
    <div className="theme-switcher" role="group" aria-label="Theme">
      {THEME_MODES.map((mode) => {
        const isSelected = preference === mode.value;
        return (
          <button
            key={mode.value}
            type="button"
            className={`theme-switcher-btn ${isSelected ? 'active' : ''}`}
            aria-pressed={isSelected}
            title={mode.title}
            onClick={() => setThemePreference(mode.value)}
          >
            {mode.label}
          </button>
        );
      })}
    </div>
  );
}
