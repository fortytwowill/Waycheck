'use client';

import { Button, Card, Group, PasswordInput, Stack, Text, Title } from '@mantine/core';
import { saveSetting } from '@/components/send-json';
import { useCallback, useState } from 'react';

import type { SentryJson } from './types';

interface Props {
  readonly sentry: SentryJson;
  readonly onSaved: () => Promise<void>;
}

/** The Company's own Sentry DSN, for error reports about its data (ADR 0001 pattern). */
export function SentryCard({ sentry, onSaved }: Props) {
  const [dsn, setDsn] = useState('');
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSaving(true);
      try {
        if (await saveSetting('/api/console/settings/sentry', { sentryDsn: dsn.trim() }, 'Sentry settings saved.')) {
          setDsn('');
          await onSaved();
        }
      } finally {
        setSaving(false);
      }
    },
    [dsn, onSaved],
  );

  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">Sentry</Title>
        <Text size="sm" c="dimmed">
          Errors on this Company&apos;s data go to your own Sentry project instead of staying in the
          platform logs. The DSN is stored encrypted and never shown again.
        </Text>
        <form onSubmit={save}>
          <Stack gap="sm">
            <PasswordInput
              label="Sentry DSN"
              description={
                sentry.configured
                  ? 'A DSN is saved. Paste a new one to replace it.'
                  : 'Copy it from your project settings in Sentry, then paste it here.'
              }
              placeholder={sentry.configured ? '••••••••••••••••' : 'https://...@o1.ingest.sentry.io/...'}
              autoComplete="off"
              value={dsn}
              onChange={(event) => setDsn(event.currentTarget.value)}
              required
            />
            <Group justify="flex-end">
              <Button type="submit" loading={saving} disabled={dsn.trim() === ''}>
                Save Sentry
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Card>
  );
}
