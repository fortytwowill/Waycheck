import { Text } from '@mantine/core';

import { WaycheckLogo } from '@/components/waycheck-logo';

/**
 * The full-screen loading state: the logo and one
 * label. Next.js shows it through `loading.tsx` while the server is still
 * building a page.
 *
 * It covers the viewport rather than sitting in the page flow, because the
 * root layout puts the Bug Report footer after every page and a full-height
 * block above it would make the page scroll.
 */
export function LoadingScreen() {
  return (
    <div className="waycheck-loading-screen" role="status">
      <WaycheckLogo state="loading" size={96} />
      <Text size="sm" c="dimmed">
        Loading Waycheck…
      </Text>
    </div>
  );
}
