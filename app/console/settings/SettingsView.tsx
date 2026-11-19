'use client';

import { Alert, Container, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useCallback, useEffect, useState } from 'react';

import { ConsoleHeader } from '@/components/console-header';

import { ContactListCard } from './ContactListCard';
import { EmailCard } from './EmailCard';
import { MessagingCard } from './MessagingCard';
import { SentryCard } from './SentryCard';
import { ServicesCard } from './ServicesCard';
import { WatchdogCard } from './WatchdogCard';
import type { SettingsJson } from './types';

/**
 * The Settings page (`docs/adr/0001` + `SPEC.md` Company configuration):
 * per-Company messaging credentials and the Monitor and Approver lists.
 * Admin only — Monitors are refused server-side before anything renders.
 */

export function SettingsView() {
  const [loading, setLoading] = useState(true);
  const [refused, setRefused] = useState<string | null>(null);
  const [data, setData] = useState<SettingsJson | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/console/settings', { cache: 'no-store' });
      if (!response.ok) throw new Error(`the settings answered ${response.status}`);
      setData((await response.json()) as SettingsJson);
      setRefused(null);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'The settings could not load.';
      setRefused(message);
      // A failed reload after a save must not blank a page that already loaded.
      notifications.show({ color: 'red', message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const header = (
    <ConsoleHeader
      title="Settings"
      links={[
        { href: '/console/live-board', label: 'Live Board' },
        { href: '/console/travellers', label: 'Travellers' },
      ]}
    />
  );

  if (loading || !data) {
    return (
      <Container size="lg" py="xl">
        <Stack gap="lg">
          {header}
          <Stack gap="lg" maw={760} w="100%" mx="auto">
            {refused ? (
              <Alert color="red" title="Settings could not load">
                {refused}
              </Alert>
            ) : (
              <Text c="dimmed">Loading settings…</Text>
            )}
          </Stack>
        </Stack>
      </Container>
    );
  }

  return (
    <Container size="lg" py="xl">
      <Stack gap="lg">
        {header}

        {/* Cards read better narrow; the header keeps the Live Board's width so it does not jump between pages. */}
        <Stack gap="lg" maw={760} w="100%" mx="auto">
          <MessagingCard credentials={data.credentials} onSaved={load} />

          <EmailCard key={`${String(data.email.configured)}:${data.email.from ?? ''}`} email={data.email} onSaved={load} />

          <SentryCard key={String(data.sentry.configured)} sentry={data.sentry} onSaved={load} />

          <ServicesCard key={String(data.sources.roadBcEnabled)} sources={data.sources} onSaved={load} />

          <ContactListCard ladder="monitor" rows={data.monitorList} onChanged={load} />

          <ContactListCard ladder="approver" rows={data.approverList} onChanged={load} />

          <WatchdogCard key={data.watchdog.intervalSec} watchdog={data.watchdog} onSaved={load} />
        </Stack>
      </Stack>
    </Container>
  );
}
