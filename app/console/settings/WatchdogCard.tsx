'use client';

import { Button, Card, Group, NumberInput, Stack, Text, Title } from '@mantine/core';
import { saveSetting } from '@/components/send-json';
import { useCallback, useState } from 'react';

import type { WatchdogJson } from './types';

interface Props {
  readonly watchdog: WatchdogJson;
  readonly onSaved: () => Promise<void>;
}

/** How often the Watchdog checks. Platform-wide, so only the operator can edit it. */
export function WatchdogCard({ watchdog, onSaved }: Props) {
  const [value, setValue] = useState<number | string>(watchdog.intervalSec);
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSaving(true);
      try {
        const saved = await saveSetting(
          '/api/console/settings/watchdog',
          { intervalSec: Number(value) },
          'Watchdog interval saved.',
        );
        if (saved) await onSaved();
      } finally {
        setSaving(false);
      }
    },
    [value, onSaved],
  );

  const locked = !watchdog.editable;
  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">Watchdog</Title>
        <Text size="sm" c="dimmed">
          How often the Watchdog checks that the worker, the job queue and the database are alive.
          One setting for every Company. A longer interval delays Degraded Mode texts by up to that
          long. A new value applies within a few seconds.
        </Text>
        <form onSubmit={save}>
          <Group align="flex-end" gap="sm">
            <NumberInput
              label="Check every (seconds)"
              min={watchdog.minSec}
              max={watchdog.maxSec}
              step={5}
              allowDecimal={false}
              value={value}
              onChange={setValue}
              disabled={locked}
            />
            <Button type="submit" loading={saving} disabled={locked} mb={2}>
              Save
            </Button>
          </Group>
        </form>
        {locked && (
          <Text size="sm" c="dimmed">
            Only the platform operator can change this.
          </Text>
        )}
      </Stack>
    </Card>
  );
}
