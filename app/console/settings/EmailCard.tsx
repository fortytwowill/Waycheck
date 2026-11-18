'use client';

import { Button, Card, Group, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import { saveSetting } from '@/components/send-json';
import { useCallback, useState } from 'react';

import { isUsableFromAddress } from '@/server/domain/email-address';

import { SourceTestButton } from './ServicesCard';
import type { EmailJson } from './types';

interface Props {
  readonly email: EmailJson;
  readonly onSaved: () => Promise<void>;
}

const FROM_RULE = 'Must be an email address, optionally as "Name <address@domain>".';

/** The Company's own Resend key, for mail sent on its behalf (`docs/adr/0010`). */
export function EmailCard({ email, onSaved }: Props) {
  const [apiKey, setApiKey] = useState('');
  const [from, setFrom] = useState(email.from ?? '');
  const [saving, setSaving] = useState(false);

  const fromProblem = from.trim() !== '' && !isUsableFromAddress(from) ? FROM_RULE : null;

  const save = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (fromProblem) return;
      const body: Record<string, string> = {};
      if (apiKey.trim()) body.resendApiKey = apiKey.trim();
      if (from.trim() && from.trim() !== email.from) body.from = from.trim();

      setSaving(true);
      try {
        if (await saveSetting('/api/console/settings/email', body, 'Email settings saved.')) {
          setApiKey('');
          await onSaved();
        }
      } finally {
        setSaving(false);
      }
    },
    [apiKey, from, email.from, fromProblem, onSaved],
  );

  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">Email (Resend)</Title>
        <Text size="sm" c="dimmed">
          Used for email sent on behalf of this Company — a test now, invitations later. Undelivered
          Alerts and sign-in links always use the platform&apos;s own email, so they still arrive if
          this key stops working.
        </Text>
        <form onSubmit={save}>
          <Stack gap="sm">
            <PasswordInput
              label="Resend API key"
              description={
                email.configured
                  ? 'A key is saved. Leave blank to keep it, or paste a new one to replace it.'
                  : 'Create one at resend.com, then paste it here.'
              }
              placeholder={email.configured ? '••••••••••••••••' : 're_...'}
              autoComplete="off"
              value={apiKey}
              onChange={(event) => setApiKey(event.currentTarget.value)}
            />
            <TextInput
              label="From address"
              description="Must be on a domain you have verified in Resend."
              placeholder="Test Co <alerts@your-domain.com>"
              value={from}
              error={fromProblem}
              onChange={(event) => setFrom(event.currentTarget.value)}
            />
            <Group justify="space-between" align="flex-start">
              <SourceTestButton source="email" label="Send test email" disabled={!email.configured} />
              <Button type="submit" loading={saving} disabled={fromProblem !== null}>
                Save email
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Card>
  );
}
