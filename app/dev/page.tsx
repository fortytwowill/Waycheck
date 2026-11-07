import { Alert, Anchor, Container, Group, Stack, Text, Title } from '@mantine/core';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { z } from 'zod';

import { assertDevTools, devLogger } from '@/dev/guard';
import { collectConsoleState, enrolledPeople } from '@/dev/queries';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';

import { JobsTable, JourneysTable, MessagesTable, SimulateForm } from './panels';

/**
 * The dev console (docs/DEVTOOLS.md). Four tabs: Simulate sends a text as a
 * chosen person, and Messages, Journeys and Jobs read what that produced.
 *
 * 404 unless assertDevTools() passes: the flag is on, the environment is not
 * production, and the request came from this machine.
 *
 * The tab is a query parameter rather than client state, so the whole console is
 * a server component, a tab is linkable, and a form post can come back to the
 * tab that shows its result.
 */

// Live rows on every request. Static optimisation would freeze the page at
// build time, when no database exists.
export const dynamic = 'force-dynamic';

const TABS = ['simulate', 'messages', 'journeys', 'jobs'] as const;

type Tab = (typeof TABS)[number];

const TAB_LABELS: Readonly<Record<Tab, string>> = {
  simulate: 'Simulate',
  messages: 'Messages',
  journeys: 'Journeys',
  jobs: 'Jobs',
};

/** The query string is external input, so it is parsed, not trusted. */
const tabSchema = z.enum(TABS).catch('simulate');
const resultSchema = z.string().max(40).optional().catch(undefined);

interface DevConsolePageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function TabLinks({ current }: { current: Tab }) {
  return (
    <Group gap="lg">
      {TABS.map((tab) => (
        <Anchor key={tab} href={`/dev?tab=${tab}`} fw={tab === current ? 700 : 400}>
          {TAB_LABELS[tab]}
        </Anchor>
      ))}
    </Group>
  );
}

export default async function DevConsolePage({ searchParams }: DevConsolePageProps) {
  const host = (await headers()).get('host');
  try {
    assertDevTools(host);
  } catch (error: unknown) {
    // Invariant 1: a developer who meets a 404 here finds the reason in the log.
    devLogger().warn('dev console refused', {
      reason: error instanceof Error ? error.message : String(error),
    });
    notFound();
  }

  const params = await searchParams;
  const tab = tabSchema.parse(params.tab);
  const result = resultSchema.parse(params.result);

  const { db } = getDb(getConfig().databaseUrl);
  const [state, people] = await Promise.all([collectConsoleState(db), enrolledPeople(db)]);

  return (
    <Container size="xl" py="lg">
      <Stack gap="md">
        <Stack gap={4}>
          <Title order={1}>Waycheck development console</Title>
          <Text c="dimmed" fz="sm">
            Development tool. Test numbers only: this slice has no Watchdog and no Voice
            Confirmation, so it is not safe for a real traveller.
          </Text>
        </Stack>

        <TabLinks current={tab} />

        {result ? (
          <Alert color={result === 'handled' ? 'green' : 'yellow'} title="Last simulated text">
            {result === 'handled' ? 'Handled.' : `Ignored: ${result}.`}
          </Alert>
        ) : null}

        {tab === 'simulate' ? <SimulateForm people={people} /> : null}
        {tab === 'messages' ? <MessagesTable messages={state.messages} /> : null}
        {tab === 'journeys' ? <JourneysTable journeys={state.journeys} /> : null}
        {tab === 'jobs' ? <JobsTable jobs={state.jobs} /> : null}
      </Stack>
    </Container>
  );
}
