'use client';

import { useComputedColorScheme } from '@mantine/core';
import { useEffect } from 'react';

/** What the Capacitor bridge puts on `window` inside the mobile shell (mobile/). */
interface CapacitorBridge {
  isNativePlatform?: () => boolean;
  Plugins?: {
    StatusBar?: { setStyle: (options: { style: 'DARK' | 'LIGHT' }) => Promise<void> };
  };
}

/**
 * iOS draws the status bar glyphs in the *system* appearance. This app can be
 * light on a dark phone, which leaves white glyphs on a white page. Inside the
 * mobile shell the Capacitor bridge is present: ask it for glyphs that match the
 * page. In a browser there is no bridge, so nothing runs.
 *
 * `Style.Dark` is light text on a dark background; `Style.Light` is dark text on
 * a light background.
 */
export function NativeStatusBar() {
  const scheme = useComputedColorScheme('light');

  useEffect(() => {
    const bridge = (window as Window & { Capacitor?: CapacitorBridge }).Capacitor;
    const statusBar = bridge?.Plugins?.StatusBar;
    if (!bridge?.isNativePlatform?.() || !statusBar) {
      return;
    }
    try {
      void statusBar.setStyle({ style: scheme === 'dark' ? 'DARK' : 'LIGHT' }).catch(() => {});
    } catch {
      // A shell built without the status-bar plugin keeps the system default.
    }
  }, [scheme]);

  return null;
}
