'use client';

import { notifications } from '@mantine/notifications';
import { useCallback, useEffect, useState } from 'react';

import {
  Alert,
  Button,
  Card,
  Container,
  Group,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';

interface FallbackRow {
  readonly personId: string;
  readonly name: string;
  readonly phone: string;
  readonly position: number;
}

interface SettingsJson {
  readonly credentials:
    | { readonly configured: false }
    | {
        readonly configured: true;
        readonly twilioAccountSid: string;
        readonly twilioFromNumber: string;
        readonly updatedAt: string;
      };
  readonly fallbacks: readonly FallbackRow[];
}

/**
 * The Settings page (`docs/adr/0001` + `SPEC.md` Company configuration):
 * per-Company messaging credentials (sealed at rest, never shown after save)
 * and the ordered Fallback contact list the escalation ladder walks. Admin
 * and owner only — Monitors are refused server-side before anything renders.
 */

export function SettingsView() {
  const [loading, setLoading] = useState(true);
  const [refused, setRefused] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<SettingsJson['credentials']>({
    configured: false,
  });
  const [fallbacks, setFallbacks] = useState<readonly FallbackRow[]>([]);

  const [accountSid, setAccountSid] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [fromNumber, setFromNumber] = useState('');
  const [savingCredentials, setSavingCredentials] = useState(false);

  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [addingContact, setAddingContact] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/console/settings', { cache: 'no-store' });
      if (!response.ok) throw new Error(`the settings answered ${response.status}`);
      const data = (await response.json()) as SettingsJson;
      setCredentials(data.credentials);
      setFallbacks(data.fallbacks);
    } catch (error: unknown) {
      setRefused(error instanceof Error ? error.message : 'The settings could not load.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const saveCredentials = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSavingCredentials(true);
      try {
        const response = await fetch('/api/console/settings/credentials', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            twilioAccountSid: accountSid.trim(),
            twilioAuthToken: authToken.trim(),
            twilioFromNumber: fromNumber.trim(),
          }),
        });
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        if (!response.ok) {
          notifications.show({ color: 'red', message: body?.error ?? 'The save failed.' });
          return;
        }
        notifications.show({ color: 'green', message: 'Credentials saved and sealed.' });
        setAuthToken('');
        await load();
      } finally {
        setSavingCredentials(false);
      }
    },
    [accountSid, authToken, fromNumber, load],
  );

  const addContact = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setAddingContact(true);
      try {
        const response = await fetch('/api/console/fallbacks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: newName.trim(), phone: newPhone.trim() }),
        });
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        if (!response.ok) {
          notifications.show({ color: 'red', message: body?.error ?? 'The contact was not added.' });
          return;
        }
        notifications.show({ color: 'green', message: 'Fallback contact added.' });
        setNewName('');
        setNewPhone('');
        await load();
      } finally {
        setAddingContact(false);
      }
    },
    [newName, newPhone, load],
  );

  const removeContact = useCallback(
    async (personId: string) => {
      const response = await fetch(
        `/api/console/fallbacks?personId=${encodeURIComponent(personId)}`,
        { method: 'DELETE' },
      );
      if (!response.ok) {
        notifications.show({ color: 'red', message: 'The contact was not removed.' });
        return;
      }
      await load();
    },
    [load],
  );

  const move = useCallback(
    async (index: number, delta: number) => {
      const order = [...fallbacks].map((row) => row.personId);
      const target = index + delta;
      if (target < 0 || target >= order.length) return;
      const [moved] = order.splice(index, 1);
      if (!moved) return;
      order.splice(target, 0, moved);

      // Optimistic reorder, rolled back if the server refuses the new order.
      setFallbacks(order.flatMap((personId, position) => {
        const row = fallbacks.find((candidate) => candidate.personId === personId);
        if (!row) return [];
        return [{ personId, name: row.name, phone: row.phone, position: position + 1 }];
      }));
      const response = await fetch('/api/console/fallbacks', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order }),
      });
      if (!response.ok) {
        notifications.show({ color: 'red', message: 'The new order was not saved.' });
        await load();
      }
    },
    [fallbacks, load],
  );

  if (loading) {
    return (
      <Container size="md" py="xl">
        <Text c="dimmed">Loading settings…</Text>
      </Container>
    );
  }

  if (refused) {
    return (
      <Container size="md" py="xl">
        <Alert color="red" title="Settings could not load">
          {refused}
        </Alert>
      </Container>
    );
  }

  return (
    <Container size="md" py="xl">
      <Stack gap="lg">
        <Title order={2}>Settings</Title>

        <Card withBorder p="lg">
          <Stack gap="sm">
            <Title order={4}>Messaging credentials (Twilio)</Title>
            <Text size="sm" c="dimmed">
              Stored encrypted at rest and never shown after saving. Outbound
              texts and calls for this Company go through this account.
            </Text>
            {credentials.configured && (
              <Text size="sm">
                Saved: {credentials.twilioAccountSid} · sending from{' '}
                {credentials.twilioFromNumber}
              </Text>
            )}
            <form onSubmit={saveCredentials}>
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
                  <Button type="submit" loading={savingCredentials}>
                    Save credentials
                  </Button>
                </Group>
              </Stack>
            </form>
          </Stack>
        </Card>

        <Card withBorder p="lg">
          <Stack gap="sm">
            <Title order={4}>Fallback contacts</Title>
            <Text size="sm" c="dimmed">
              Tried in this order when the Monitor does not answer an alert:
              texted first, then called. Remove from the bottom of the list
              first — the ladder walks top to bottom.
            </Text>
            {fallbacks.length > 0 ? (
              <Table verticalSpacing="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th w={60}>#</Table.Th>
                    <Table.Th>Name</Table.Th>
                    <Table.Th>Phone</Table.Th>
                    <Table.Th w={120}>Order</Table.Th>
                    <Table.Th w={70}>Remove</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {fallbacks.map((row, index) => (
                    <Table.Tr key={row.personId}>
                      <Table.Td>{row.position}</Table.Td>
                      <Table.Td>{row.name}</Table.Td>
                      <Table.Td>{row.phone}</Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          <Button
                            variant="default"
                            size="compact-xs"
                            aria-label={`Move ${row.name} up`}
                            disabled={index === 0}
                            onClick={() => void move(index, -1)}
                          >
                            ↑
                          </Button>
                          <Button
                            variant="default"
                            size="compact-xs"
                            aria-label={`Move ${row.name} down`}
                            disabled={index === fallbacks.length - 1}
                            onClick={() => void move(index, 1)}
                          >
                            ↓
                          </Button>
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        <Button
                          variant="subtle"
                          color="red"
                          size="compact-xs"
                          aria-label={`Remove ${row.name}`}
                          onClick={() => void removeContact(row.personId)}
                        >
                          Remove
                        </Button>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            ) : (
              <Text size="sm" c="dimmed">
                No fallback contacts yet — alerts stop after the Monitor.
              </Text>
            )}

            <form onSubmit={addContact}>
              <Group align="flex-end" gap="sm">
                <TextInput
                  label="Name"
                  required
                  value={newName}
                  onChange={(event) => setNewName(event.currentTarget.value)}
                />
                <TextInput
                  label="Phone"
                  placeholder="+15551234567"
                  required
                  value={newPhone}
                  onChange={(event) => setNewPhone(event.currentTarget.value)}
                />
                <Button type="submit" variant="light" loading={addingContact} mb={10}>
                  Add contact
                </Button>
              </Group>
            </form>
          </Stack>
        </Card>
      </Stack>
    </Container>
  );
}
