'use client';

import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import type { ReactNode } from 'react';
import { theme } from '@/theme';

interface ProvidersProps {
  children: ReactNode;
}

/**
 * Must be a client component: the theme carries the Card `classNames` resolver,
 * and a server layout cannot pass a function to a client component.
 * See docs/FRONTEND.md.
 */
export function Providers({ children }: ProvidersProps) {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <Notifications />
      {children}
    </MantineProvider>
  );
}
