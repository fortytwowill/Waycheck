'use client';

import { Badge, Button, Card, Group, Stack, Table, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import Link from 'next/link';
import { useCallback, useState } from 'react';

import { sendJson } from '@/components/send-json';

import type { Ladder, ListEntryJson } from './types';

interface Props {
  readonly ladder: Ladder;
  readonly rows: readonly ListEntryJson[];
  readonly onChanged: () => Promise<void>;
}

const TITLE: Record<Ladder, string> = {
  monitor: 'Monitor and Fallbacks',
  approver: 'Approver and Fallbacks',
};

const DESCRIPTION: Record<Ladder, string> = {
  monitor:
    'The person at the top is the Monitor every new Journey gets. Everyone below is a Fallback, tried in order when the Monitor does not answer an alert: texted first, then called. Move someone to the top to make them the Monitor.',
  approver:
    'The person at the top is asked by text to approve when added time pushes a Journey’s Risk Score above the threshold. Everyone below is tried in order if they do not answer.',
};

const ROLE: Record<Ladder, string> = { monitor: 'Monitor', approver: 'Approver' };

const EMPTY: Record<Ladder, string> = {
  monitor: 'No Monitor yet. New Journeys cannot be declared until someone is on this list.',
  approver: 'No Approver yet. The first person you approve becomes the Approver.',
};

/**
 * One Company's two ordered contact lists: the person at the top is the
 * Monitor (or Approver) and everyone below is a Fallback. Reorder and remove
 * here; people join through an invitation from the Travellers page.
 */
export function ContactListCard({ ladder, rows, onChanged }: Props) {
  // A reorder shows at once; it only applies while the server list it was made from is current.
  const [optimistic, setOptimistic] = useState<{
    base: readonly ListEntryJson[];
    list: readonly ListEntryJson[];
  } | null>(null);
  const shown = optimistic?.base === rows ? optimistic.list : rows;

  // The last Monitor cannot be removed: every new Journey needs one.
  const onlyMonitor = ladder === 'monitor' && shown.length === 1;

  const remove = useCallback(
    async (personId: string) => {
      const { ok, body } = await sendJson(
        `/api/console/contacts?ladder=${ladder}&personId=${encodeURIComponent(personId)}`,
        'DELETE',
      );
      if (!ok) {
        notifications.show({ color: 'red', message: body?.error ?? 'The contact was not removed.' });
        return;
      }
      await onChanged();
    },
    [ladder, onChanged],
  );

  const move = useCallback(
    async (index: number, delta: number) => {
      const order = shown.map((row) => row.personId);
      const target = index + delta;
      if (target < 0 || target >= order.length) return;
      const [moved] = order.splice(index, 1);
      if (!moved) return;
      order.splice(target, 0, moved);

      // Optimistic reorder, rolled back if the server refuses the new order.
      setOptimistic({
        base: rows,
        list: order.flatMap((personId, position) => {
          const row = shown.find((candidate) => candidate.personId === personId);
          return row ? [{ ...row, position: position + 1 }] : [];
        }),
      });
      const { ok, body } = await sendJson('/api/console/contacts', 'PATCH', { ladder, order });
      if (!ok) {
        notifications.show({ color: 'red', message: body?.error ?? 'The new order was not saved.' });
        await onChanged();
      }
    },
    [ladder, rows, shown, onChanged],
  );

  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">{TITLE[ladder]}</Title>
        <Text size="sm" c="dimmed">
          {DESCRIPTION[ladder]}
        </Text>

        {shown.length > 0 ? (
          <Table.ScrollContainer minWidth={680} className="waycheck-rows">
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th w={60}>#</Table.Th>
                  <Table.Th w={110}>Role</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Phone</Table.Th>
                  <Table.Th>Email</Table.Th>
                  <Table.Th w={120}>Order</Table.Th>
                  <Table.Th w={70}>Remove</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {shown.map((row, index) => (
                  <Table.Tr key={row.personId}>
                    <Table.Td data-label="Position">{row.position}</Table.Td>
                    <Table.Td data-label="Role">
                      {index === 0 ? (
                        <Badge variant="light">{ROLE[ladder]}</Badge>
                      ) : (
                        <Text size="sm" c="dimmed">
                          Fallback {index}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td data-label="Name">{row.name}</Table.Td>
                    <Table.Td data-label="Phone">{row.phone}</Table.Td>
                    <Table.Td data-label="Email">{row.email ?? '—'}</Table.Td>
                    <Table.Td data-label="Order">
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
                          disabled={index === shown.length - 1}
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
                        disabled={onlyMonitor}
                        onClick={() => void remove(row.personId)}
                      >
                        Remove
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        ) : (
          <Text size="sm" c="dimmed">
            {EMPTY[ladder]}
          </Text>
        )}

        <Group justify="space-between" align="center" wrap="wrap">
          <Text size="sm" c="dimmed">
            To add someone, invite them from the Travellers page. They join the bottom of this list once you approve
            them.
          </Text>
          <Button component={Link} href="/console/travellers" variant="light" size="compact-sm">
            {ladder === 'monitor' ? 'Invite a Monitor' : 'Invite an Approver'}
          </Button>
        </Group>
      </Stack>
    </Card>
  );
}
