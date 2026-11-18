'use client';

import { Button, Code, Container, Group, Stack, Text, Title } from '@mantine/core';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useSyncExternalStore } from 'react';

import { WaycheckLogo } from '@/components/waycheck-logo';
import { BRAND_GRADIENT } from '@/theme';

/**
 * The 404 page's content, in two parts so that what a person sees is a plain
 * function of its props: `NotFoundContent` draws, `NotFoundView` reads the
 * browser.
 */

// Never notifies: both values below are fixed for the life of the page. A
// module-level function so React sees the same subscription on every render.
const subscribeNever = () => () => {};

export interface NotFoundContentProps {
  /** The address that was asked for, or null until the browser has reported it. */
  readonly path: string | null;
  readonly canGoBack: boolean;
  readonly onGoBack: () => void;
}

export function NotFoundContent({ path, canGoBack, onGoBack }: NotFoundContentProps) {
  return (
    <Container size={420} py="xl">
      <Stack align="center" gap="md">
        <WaycheckLogo state="missing" size={120} />
        <Text component="p" variant="gradient" gradient={BRAND_GRADIENT} fw={700} fz={72} lh={1}>
          404
        </Text>
        <Title order={1} size="h2" ta="center">
          Page not found
        </Title>
        {path !== null && <Code style={{ wordBreak: 'break-all' }}>{path}</Code>}
        <Text ta="center" c="dimmed">
          The link may be out of date, or the page may have moved.
        </Text>
        <Group justify="center">
          <Button component={Link} href="/">
            Back to home
          </Button>
          {canGoBack && (
            <Button variant="default" onClick={onGoBack}>
              Go back
            </Button>
          )}
        </Group>
      </Stack>
    </Container>
  );
}

export function NotFoundView() {
  const router = useRouter();
  const pathname = usePathname();
  // Next.js builds this page once, ahead of time, not once per address, so the
  // address is shown only once the browser has taken over. Same pattern as
  // ThemeToggle: false on the server and while hydrating, true after.
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  // "Go back" is for someone who arrived from inside Waycheck. Next.js keeps no
  // counterpart to react-router's `location.key === 'default'`; the browser's
  // Navigation API answers it directly, because it lists this tab's same-origin
  // entries only. A browser without that API gets "Back to home" alone.
  const canGoBack = useSyncExternalStore(
    subscribeNever,
    () => 'navigation' in window && window.navigation.canGoBack,
    () => false,
  );

  return (
    <NotFoundContent
      path={mounted ? pathname : null}
      canGoBack={canGoBack}
      onGoBack={() => router.back()}
    />
  );
}
