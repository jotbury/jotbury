export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'jotbury.theme';

type ThemeListener = (preference: ThemePreference, resolved: ResolvedTheme) => void;

const listeners = new Set<ThemeListener>();
let initialized = false;
let currentPreference: ThemePreference = 'system';
let currentResolved: ResolvedTheme = 'light';

function isThemePref(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function getStoredTheme(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePref(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === 'system' ? getSystemTheme() : preference;
}

export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference);
  currentPreference = preference;
  currentResolved = resolved;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.style.colorScheme = resolved;
  }
  return resolved;
}

function notify(): void {
  for (const listener of listeners) {
    listener(currentPreference, currentResolved);
  }
}

export function setThemePreference(preference: ThemePreference): ResolvedTheme {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    /* ignore storage errors */
  }
  const resolved = applyTheme(preference);
  notify();
  return resolved;
}

export function getThemeState(): { preference: ThemePreference; resolved: ResolvedTheme } {
  return { preference: currentPreference, resolved: currentResolved };
}

export function subscribeTheme(listener: ThemeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function initTheme(): () => void {
  applyTheme(getStoredTheme());
  if (initialized || typeof window === 'undefined') {
    return () => {};
  }
  initialized = true;

  const media =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  const handleMedia = () => {
    if (currentPreference === 'system') {
      applyTheme('system');
      notify();
    }
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    const nextPref = isThemePref(event.newValue) ? event.newValue : 'system';
    applyTheme(nextPref);
    notify();
  };

  media?.addEventListener('change', handleMedia);
  window.addEventListener('storage', handleStorage);

  return () => {
    media?.removeEventListener('change', handleMedia);
    window.removeEventListener('storage', handleStorage);
    initialized = false;
  };
}
