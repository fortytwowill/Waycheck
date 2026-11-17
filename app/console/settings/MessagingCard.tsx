'use client';

import { Button, Card, Group, Stack, Text, TextInput, Title } from '@mantine/core';
import { saveSetting } from '@/components/send-json';
import { useCallback, useState } from 'react';

import type { CredentialsJson } from './types';

interface Props {
  readonly credentials: CredentialsJson;
  readonly onSaved: () => Promise<void>;
}

/** Per-Company Twilio credentials: sealed at rest, never shown after saving. */
export function MessagingCard({ credentials, onSaved }: Props) {
  const [accountSid, setAccountSid] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [fromNumber, setFromNumber] = useState('');
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSaving(true);
      try {
        const saved = await saveSetting(
          '/api/console/settings',
          {
            twilioAccountSid: accountSid.trim(),
            twilioAuthToken: authToken.trim(),
            twilioFromNumber: fromNumber.trim(),
          },
          'Credentials saved and sealed.',
        );
        if (saved) {
          setAuthToken('');
          await onSaved();
        }
      } finally {
        setSaving(false);
      }
    },
    [accountSid, authToken, fromNumber, onSaved],
  );

  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">Messaging credentials (Twilio)</Title>
        <Text size="sm" c="dimmed">
          Stored encrypted at rest and never shown after saving. Outbound texts and calls for this
          Company go through this account.
        </Text>
        {credentials.configured && (
          <Text size="sm">
            Saved: {credentials.twilioAccountSid} · sending from {credentials.twilioFromNumber}
          </Text>
        )}
        <form onSubmit={save}>
          <Stack gap="sm">
            <TextInput
              label="Twilio Account SID"
              placeholder="AC…"
              required
              value={accountSid}
              onChange={(event) => setAccountSid(event.currentTarget.value)}
            />
            <TextInput
              label="Auth token"
              description="Pasted fresh each time — the saved one is never shown."
              placeholder="paste the token — it is stored sealed"
              type="password"
              required
              value={authToken}
              onChange={(event) => setAuthToken(event.currentTarget.value)}
            />
            <TextInput
              label="Sending number"
              placeholder="+15551234567"
              required
              value={fromNumber}
              onChange={(event) => setFromNumber(event.currentTarget.value)}
            />
            <Group justify="flex-end">
              <Button type="submit" loading={saving}>
                Save credentials
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Card>
  );
}
