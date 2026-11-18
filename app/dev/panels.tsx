import { Alert, Button, Code, NativeSelect, Stack, Table, Text, Textarea } from '@mantine/core';

import type { DevJourney, DevJobs, DevMessage, DevPerson } from '@/dev/queries';

/**
 * The dev console's four panels (docs/DEVTOOLS.md). Three are read-only: the
 * console never edits state by hand, so it cannot hide a bug in the transition
 * rules. The fourth posts a text through the same path a real one takes.
 *
 * Server components throughout. The Mantine inputs below render ordinary form
 * controls with `name` attributes, so Simulate submits without any client
 * JavaScript of its own.
 */

/** Instants are shown in full UTC: a dev tool must not be ambiguous about time. */
function stamp(value: Date | null): string {
  return value ? value.toISOString().replace('T', ' ').replace('.000Z', 'Z') : '-';
}

function Empty({ what }: { what: string }) {
  return <Text c="dimmed">No {what} yet.</Text>;
}

export function MessagesTable({ messages }: { messages: readonly DevMessage[] }) {
  if (messages.length === 0) {
    return <Empty what="messages" />;
  }

  return (
    <Table striped withTableBorder fz="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Time</Table.Th>
          <Table.Th>Direction</Table.Th>
          <Table.Th>Person</Table.Th>
          <Table.Th>Purpose</Table.Th>
          <Table.Th>Status</Table.Th>
          <Table.Th>Attempts</Table.Th>
          <Table.Th>Body</Table.Th>
          <Table.Th>Error</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {messages.map((message) => (
          <Table.Tr key={message.id}>
            <Table.Td ff="monospace">{stamp(message.createdAt)}</Table.Td>
            <Table.Td>{message.direction}</Table.Td>
            <Table.Td>{message.person ?? 'unknown sender'}</Table.Td>
            <Table.Td>{message.purpose}</Table.Td>
            <Table.Td>{message.status}</Table.Td>
            <Table.Td>{message.attempts}</Table.Td>
            <Table.Td>{message.body}</Table.Td>
            <Table.Td>{message.error ?? '-'}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function CheckInList({ journey }: { journey: DevJourney }) {
  if (journey.checkIns.length === 0) {
    return <Text c="dimmed">none</Text>;
  }

  return (
    <Stack gap={2}>
      {journey.checkIns.map((checkIn) => (
        <Text key={checkIn.seq} fz="xs" ff="monospace">
          {checkIn.seq} of {checkIn.total}: {checkIn.state}, due {stamp(checkIn.dueAt)}
          {checkIn.flagAlertedAt ? `, Monitor alerted ${stamp(checkIn.flagAlertedAt)}` : ''}
        </Text>
      ))}
    </Stack>
  );
}

export function JourneysTable({ journeys }: { journeys: readonly DevJourney[] }) {
  if (journeys.length === 0) {
    return <Empty what="Journeys" />;
  }

  return (
    <Table striped withTableBorder fz="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Traveller</Table.Th>
          <Table.Th>State</Table.Th>
          <Table.Th>Step</Table.Th>
          <Table.Th>From</Table.Th>
          <Table.Th>To</Table.Th>
          <Table.Th>Departure</Table.Th>
          <Table.Th>Arrival</Table.Th>
          <Table.Th>Started</Table.Th>
          <Table.Th>Closed because</Table.Th>
          <Table.Th>Check-ins</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {journeys.map((journey) => (
          <Table.Tr key={journey.id}>
            <Table.Td>{journey.traveller}</Table.Td>
            <Table.Td>{journey.state}</Table.Td>
            <Table.Td>{journey.step ?? '-'}</Table.Td>
            <Table.Td>{journey.startPoint ?? '-'}</Table.Td>
            <Table.Td>{journey.destination ?? '-'}</Table.Td>
            <Table.Td ff="monospace">{stamp(journey.plannedDeparture)}</Table.Td>
            <Table.Td ff="monospace">{stamp(journey.expectedArrival)}</Table.Td>
            <Table.Td ff="monospace">{stamp(journey.startedAt)}</Table.Td>
            <Table.Td>{journey.closeReason ?? '-'}</Table.Td>
            <Table.Td>
              <CheckInList journey={journey} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function JobsTable({ jobs }: { jobs: DevJobs }) {
  if ('unavailable' in jobs) {
    // Invariant 1: say why the tab is empty rather than showing nothing.
    return (
      <Alert color="yellow" title="The job queue cannot be read">
        {jobs.unavailable}
      </Alert>
    );
  }

  if (jobs.rows.length === 0) {
    return <Empty what="jobs" />;
  }

  return (
    <Table striped withTableBorder fz="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Queue</Table.Th>
          <Table.Th>State</Table.Th>
          <Table.Th>Retries</Table.Th>
          <Table.Th>Not before</Table.Th>
          <Table.Th>Queued</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {jobs.rows.map((job) => (
          <Table.Tr key={`${job.queue}-${job.createdOn.toISOString()}-${job.state}`}>
            <Table.Td>{job.queue}</Table.Td>
            <Table.Td>{job.state}</Table.Td>
            <Table.Td>{job.retries}</Table.Td>
            <Table.Td ff="monospace">{stamp(job.startAfter)}</Table.Td>
            <Table.Td ff="monospace">{stamp(job.createdOn)}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function SimulateForm({ people }: { people: readonly DevPerson[] }) {
  if (people.length === 0) {
    return (
      <Alert color="yellow" title="Nobody is enrolled">
        Run <Code>bun run seed</Code> to create the Company, the Monitor and the Traveller.
      </Alert>
    );
  }

  return (
    <form method="post" action="/api/dev/simulate">
      <Stack gap="sm" maw={480}>
        <NativeSelect
          name="personId"
          label="Send as"
          description="The text arrives as though this person had sent it."
          data={people.map((person) => ({
            value: person.id,
            label: `${person.name} (${person.role}, ${person.phone})`,
          }))}
        />
        <Textarea
          name="body"
          label="Message"
          description="Try JOURNEY, then answer each question."
          placeholder="JOURNEY"
          autosize
          minRows={2}
          required
        />
        <Button type="submit" w="fit-content">
          Send text
        </Button>
      </Stack>
    </form>
  );
}
