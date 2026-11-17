'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  Container,
  Flex,
  Group,
  Modal,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { clockDateTime } from '@/components/clock-time';
import { ConsoleHeader } from '@/components/console-header';
import { sendJson } from '@/components/send-json';
import type { PersonRole } from '@/server/db/schema';

import { EditTravellerDialog } from './EditTravellerDialog';
import {
  emergencyContactText,
  ROLE_LABEL,
  type InvitedJson,
  type SubmittedJson,
  type TravellerJson,
  type TravellersJson,
} from './types';

type Body = { error?: string; emailSent?: boolean | null; resent?: boolean };

const EMAIL_WARNING = ' The email could not be sent; check Email settings.';

/**
 * Travellers page (`GLOSSARY.md` Enrolment): Admins invite a Traveller, Monitor
 * or Approver by number or email, review what people sent, and edit or remove
 * Travellers. Monitors and Approvers see a read-only Travellers list. Every
 * action reloads the lists from the server.
 */
export function TravellersView({ manage }: { readonly manage: boolean }) {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [data, setData] = useState<TravellersJson | null>(null);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [inviting, setInviting] = useState(false);
  const [role, setRole] = useState<PersonRole>('traveller');
  const [rejecting, setRejecting] = useState<SubmittedJson | null>(null);
  const [removing, setRemoving] = useState<TravellerJson | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [editing, setEditing] = useState<TravellerJson | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/console/travellers', { cache: 'no-store' });
      if (!response.ok) throw new Error(`the Travellers answered ${response.status}`);
      setData((await response.json()) as TravellersJson);
      setFailed(null);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'The Travellers could not load.';
      setFailed(message);
      notifications.show({ color: 'red', message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const invite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setInviting(true);
    try {
      const { ok, body } = await sendJson<Body>('/api/console/travellers', 'POST', {
        role,
        phone: phone.trim(),
        email: email.trim(),
      });
      if (!ok) {
        notifications.show({ color: 'red', message: body?.error ?? 'The link was not sent.' });
        return;
      }
      notifications.show({
        color: 'green',
        message:
          (body?.resent ? 'A new enrolment link was sent.' : 'Enrolment link sent.') +
          (body?.emailSent === false ? EMAIL_WARNING : ''),
      });
      setPhone('');
      setEmail('');
      await load();
    } finally {
      setInviting(false);
    }
  };

  const resend = async (row: InvitedJson) => {
    const { ok, body } = await sendJson<Body>('/api/console/travellers', 'POST', {
      role: row.role,
      phone: row.invitedPhone ?? '',
      email: row.invitedEmail ?? '',
    });
    notifications.show(
      ok
        ? {
            color: 'green',
            message: 'A new enrolment link was sent.' + (body?.emailSent === false ? EMAIL_WARNING : ''),
          }
        : { color: 'red', message: body?.error ?? 'The link was not sent.' },
    );
    await load();
  };

  const cancel = async (row: InvitedJson) => {
    const { ok, body } = await sendJson<Body>(`/api/console/travellers/enrolments/${row.enrolmentId}`, 'DELETE');
    if (!ok) notifications.show({ color: 'red', message: body?.error ?? 'The invitation was not cancelled.' });
    await load();
  };

  const decide = async (row: SubmittedJson, decision: 'approve' | 'reject') => {
    const { ok, body } = await sendJson<Body>(`/api/console/travellers/enrolments/${row.enrolmentId}`, 'POST', {
      decision,
    });
    if (!ok) {
      notifications.show({ color: 'red', message: body?.error ?? 'The decision was not saved.' });
    } else if (decision === 'approve') {
      notifications.show({
        color: 'green',
        message:
          `${row.name} is approved and has been sent instructions.` +
          (body?.emailSent === false ? EMAIL_WARNING : ''),
      });
    }
    setRejecting(null);
    await load();
  };

  const remove = async (who: TravellerJson) => {
    const { ok, body } = await sendJson<Body>(`/api/console/travellers/${who.personId}`, 'DELETE');
    if (!ok) {
      setRemoveError(body?.error ?? 'The Traveller was not removed.');
      return;
    }
    setRemoving(null);
    await load();
  };

  const header = (
    <ConsoleHeader
      title="Travellers"
      links={[
        { href: '/console/live-board', label: 'Live Board' },
        manage
          ? { href: '/console/settings', label: 'Settings' }
          : { href: '/console/reports', label: 'Reports' },
      ]}
    />
  );

  if (loading || !data) {
    return (
      <Container size="lg" py="xl">
        <Stack gap="lg">
          {header}
          {failed ? (
            <Alert color="red" title="Travellers could not load">
              {failed}
            </Alert>
          ) : (
            <Text c="dimmed">Loading Travellers…</Text>
          )}
        </Stack>
      </Container>
    );
  }

  if (!data.manage) {
    return (
      <Container size="lg" py="xl">
        <Stack gap="lg">
          {header}
          <Stack gap="lg" maw={960} w="100%" mx="auto">
            <Card withBorder p="lg">
              <Stack gap="sm">
                <Title order={2} size="h4">Travellers</Title>
                {data.travellers.length === 0 ? (
                  <Text size="sm" c="dimmed">No Travellers yet.</Text>
                ) : (
                  <Table.ScrollContainer minWidth={720} className="waycheck-rows">
                    <Table verticalSpacing="xs">
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>Name</Table.Th>
                          <Table.Th>Phone</Table.Th>
                          <Table.Th>Emergency contact</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {data.travellers.map((who) => (
                          <Table.Tr key={who.personId}>
                            <Table.Td>{who.name}</Table.Td>
                            <Table.Td data-label="Phone">{who.phone}</Table.Td>
                            <Table.Td data-label="Emergency contact">{emergencyContactText(who)}</Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                )}
              </Stack>
            </Card>
          </Stack>
        </Stack>
      </Container>
    );
  }

  return (
    <Container size="lg" py="xl">
      <Stack gap="lg">
        {header}
        <Stack gap="lg" maw={960} w="100%" mx="auto">
          <Card withBorder p="lg">
            <form onSubmit={invite}>
              <Stack gap="sm">
                <Title order={2} size="h4">Send an invitation</Title>
                <Text size="sm" c="dimmed">
                  Choose who you are inviting, then enter their mobile number, their email, or both. Waycheck sends
                  them a link to a form: Travellers add an emergency contact, and Monitors and Approvers read and
                  accept their duties. You approve each person below before they are added.
                </Text>
                <Text size="sm" fw={500}>Who are you inviting?</Text>
                <SegmentedControl
                  value={role}
                  onChange={(value) => setRole(value as PersonRole)}
                  data={[
                    { label: ROLE_LABEL.traveller, value: 'traveller' },
                    { label: ROLE_LABEL.monitor, value: 'monitor' },
                    { label: ROLE_LABEL.approver, value: 'approver' },
                  ]}
                />
                <Flex
                  direction={{ base: 'column', sm: 'row' }}
                  align={{ base: 'stretch', sm: 'flex-end' }}
                  gap="md"
                  wrap="wrap"
                >
                  <TextInput label="Phone" type="tel" placeholder="403 555 0123" value={phone}
                    onChange={(e) => setPhone(e.currentTarget.value)} />
                  <TextInput label="Email" type="email" placeholder="name@example.com" value={email}
                    onChange={(e) => setEmail(e.currentTarget.value)} />
                  <Button type="submit" loading={inviting}>Send enrolment link</Button>
                </Flex>
              </Stack>
            </form>
          </Card>

          <Card withBorder p="lg">
            <Stack gap="sm">
              <Title order={2} size="h4">Waiting for your review</Title>
              {data.submitted.length === 0 ? (
                <Text size="sm" c="dimmed">Nobody is waiting for review.</Text>
              ) : (
                <Table.ScrollContainer minWidth={720} className="waycheck-rows">
                  <Table verticalSpacing="xs">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Name</Table.Th>
                        <Table.Th>Role</Table.Th>
                        <Table.Th>Phone</Table.Th>
                        <Table.Th>Email</Table.Th>
                        <Table.Th>Emergency contact</Table.Th>
                        <Table.Th>Sent</Table.Th>
                        <Table.Th />
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {data.submitted.map((row) => (
                        <Table.Tr key={row.enrolmentId}>
                          <Table.Td>{row.name}</Table.Td>
                          <Table.Td data-label="Role">{ROLE_LABEL[row.role]}</Table.Td>
                          <Table.Td data-label="Phone">{row.phone}</Table.Td>
                          <Table.Td data-label="Email">{row.email}</Table.Td>
                          <Table.Td data-label="Emergency contact">{emergencyContactText(row)}</Table.Td>
                          <Table.Td data-label="Sent">{clockDateTime(row.submittedAt)}</Table.Td>
                          <Table.Td>
                            <Group gap="xs" wrap="nowrap">
                              <Button size="compact-sm" color="green" onClick={() => void decide(row, 'approve')}>
                                Approve
                              </Button>
                              <Button size="compact-sm" variant="default" onClick={() => setRejecting(row)}>
                                Reject
                              </Button>
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </Stack>
          </Card>

          <Card withBorder p="lg">
            <Stack gap="sm">
              <Title order={2} size="h4">Invited</Title>
              {data.invited.length === 0 ? (
                <Text size="sm" c="dimmed">No invitations waiting.</Text>
              ) : (
                <Table.ScrollContainer minWidth={720} className="waycheck-rows">
                  <Table verticalSpacing="xs">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Sent to</Table.Th>
                        <Table.Th>Role</Table.Th>
                        <Table.Th>Link sent</Table.Th>
                        <Table.Th>Expires</Table.Th>
                        <Table.Th />
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {data.invited.map((row) => (
                        <Table.Tr key={row.enrolmentId}>
                          <Table.Td>{[row.invitedPhone, row.invitedEmail].filter(Boolean).join(' and ')}</Table.Td>
                          <Table.Td data-label="Role">{ROLE_LABEL[row.role]}</Table.Td>
                          <Table.Td data-label="Link sent">{clockDateTime(row.linkSentAt)}</Table.Td>
                          <Table.Td data-label="Expires">
                            {row.expired ? <Badge color="red">Expired</Badge> : clockDateTime(row.expiresAt)}
                          </Table.Td>
                          <Table.Td>
                            <Group gap="xs" wrap="nowrap">
                              <Button size="compact-sm" variant="light" onClick={() => void resend(row)}>
                                Resend link
                              </Button>
                              <Button size="compact-sm" variant="default" onClick={() => void cancel(row)}>
                                Cancel
                              </Button>
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </Stack>
          </Card>

          <Card withBorder p="lg">
            <Stack gap="sm">
              <Title order={2} size="h4">Travellers</Title>
              {data.travellers.length === 0 ? (
                <Text size="sm" c="dimmed">No Travellers yet. Invite someone above.</Text>
              ) : (
                <Table.ScrollContainer minWidth={720} className="waycheck-rows">
                  <Table verticalSpacing="xs">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Name</Table.Th>
                        <Table.Th>Phone</Table.Th>
                        <Table.Th>Email</Table.Th>
                        <Table.Th>Emergency contact</Table.Th>
                        <Table.Th />
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {data.travellers.map((who) => (
                        <Table.Tr key={who.personId}>
                          <Table.Td>{who.name}</Table.Td>
                          <Table.Td data-label="Phone">{who.phone}</Table.Td>
                          <Table.Td data-label="Email">{who.email ?? '—'}</Table.Td>
                          <Table.Td data-label="Emergency contact">{emergencyContactText(who)}</Table.Td>
                          <Table.Td>
                            <Group gap="xs" wrap="nowrap">
                              <Button size="compact-sm" variant="light" onClick={() => setEditing(who)}>
                                Edit
                              </Button>
                              <Button
                                size="compact-sm"
                                variant="subtle"
                                color="red"
                                onClick={() => {
                                  setRemoveError(null);
                                  setRemoving(who);
                                }}
                              >
                                Remove
                              </Button>
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </Stack>
          </Card>
        </Stack>
      </Stack>

      <Modal opened={rejecting !== null} onClose={() => setRejecting(null)} title={`Reject ${rejecting?.name ?? ''}'s enrolment?`}>
        <Stack gap="sm">
          <Text size="sm">They will not be able to use Waycheck. You can invite them again later.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRejecting(null)}>Cancel</Button>
            <Button color="red" onClick={() => rejecting && void decide(rejecting, 'reject')}>Reject</Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={removing !== null} onClose={() => setRemoving(null)} title={`Remove ${removing?.name ?? ''}?`}>
        <Stack gap="sm">
          <Text size="sm">Waycheck will ignore their texts. Their past Journeys stay in Reports.</Text>
          {removeError && <Alert color="red">{removeError}</Alert>}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button color="red" onClick={() => removing && void remove(removing)}>Remove</Button>
          </Group>
        </Stack>
      </Modal>

      {editing && (
        <EditTravellerDialog traveller={editing} onClose={() => setEditing(null)} onSaved={load} />
      )}
    </Container>
  );
}
