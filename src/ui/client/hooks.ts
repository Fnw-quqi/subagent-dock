import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { DashboardState, IDashboardStore, ThemePreference, UiLanguage } from './types.js';

export function useDashboardState(store: IDashboardStore): DashboardState {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(() => onStoreChange()),
    [store],
  );
  const getSnapshot = useCallback(() => store.getState(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useDocumentAppearance(language: UiLanguage, theme: ThemePreference): void {
  useEffect(() => {
    const root = document.documentElement;
    root.lang = language;
    root.dataset.sdTheme = theme;

    const applyDarkClass = () => {
      let isDark = false;
      if (theme === 'dark') {
        isDark = true;
      } else if (theme === 'light') {
        isDark = false;
      } else {
        const hostTheme = root.dataset.hostTheme;
        if (hostTheme === 'dark') isDark = true;
        else if (hostTheme === 'light') isDark = false;
        else if (typeof window.matchMedia === 'function') {
          isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        }
      }
      root.classList.toggle('dark', isDark);
    };

    applyDarkClass();

    const mql =
      theme === 'system' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onHostTheme = () => applyDarkClass();
    mql?.addEventListener?.('change', applyDarkClass);
    window.addEventListener('sadock:host-theme', onHostTheme);

    return () => {
      mql?.removeEventListener?.('change', applyDarkClass);
      window.removeEventListener('sadock:host-theme', onHostTheme);
    };
  }, [language, theme]);
}
