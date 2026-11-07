'use client';

import { Alert, Card, Container, Group, Stack, Table, Text, Title } from '@mantine/core';
import { useCallback, useEffect, useRef, useState } from 'react';

import { BOARD_STALE_MESSAGE, boardHealth, isBoardStale } from '@/server/domain/live-board';

/**
 * The Live Board (`SPEC.md` Reliability 7): every Journey underway, refreshed
 * every 15 seconds, with truthful staleness and worker-health banners. The
 * staleness and health rules are the tested pure functions in
 * `src/server/domain/live-board.ts` — this component only renders their
 * verdicts.
 */

const REFRESH_INTERVAL_MS = 15_000;
/** A refresh older than this turns the board grey, per the same rule. */
const STALE_AFTER_SEC = 60;

interface BoardRowJson {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly monitorName: string;
  readonly startPoint: string;
  readonly destination: string;
  readonly startedAt: string;
  readonly expectedArrival: string;
  readonly lastCheckInAt: string | null;
  readonly nextCheckInDueAt: string | null;
  readonly flaggedCount: number;
  readonly undeliveredAlertCount: number;
}

interface BoardJson {
  readonly rows: readonly BoardRowJson[];
  readonly health: {
    readonly heartbeatAgeSec: number | null;
    readonly outageOpen: boolean;
    readonly outageSince: string | null;
  };
  readonly readAt: string;
}

function clockTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function LiveBoardView() {
  const [board, setBoard] = useState<BoardJson | null>(null);
  const [lastRefreshAt, setLastRefreshAt] = useState<number | null>(null);
  const [lastRefreshFailed, setLastRefreshFailed] = useState(false);
  const failureRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/console/live-board', { cache: 'no-store' });
      if (!response.ok) throw new Error(`the board answered ${response.status}`);
      const data = (await response.json()) as BoardJson;
      setBoard(data);
      failureRef.current = false;
      setLastRefreshFailed(false);
      setLastRefreshAt(Date.now());
    } catch {
      failureRef.current = true;
      setLastRefreshFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  // The staleness rule re-evaluates on every render tick, so the board greys
  // itself out the moment the last success passes the threshold, even between
  // refreshes.
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  const lastRefreshAgeSec =
    lastRefreshAt === null || failureRef.current ? null : Math.max(0, nowSec - Math.floor(lastRefreshAt / 1000));
  const stale = isBoardStale({ lastRefreshAgeSec, lastRefreshFailed });

  const health = board
    ? boardHealth({
        heartbeatAgeSec: board.health.heartbeatAgeSec,
        staleAfterSec: STALE_AFTER_SEC,
        outageOpen: board.health.outageOpen,
      })
    : 'unknown';

  return (
    <Container size="lg" py="xl">
      <Stack gap="md">
        <Title order={2}>Live Board</Title>

        {stale && (
          <Alert color="gray" title={BOARD_STALE_MESSAGE}>
            The last refresh {lastRefreshFailed ? 'failed' : `was ${lastRefreshAgeSec ?? '?'} seconds ago`}.
          </Alert>
        )}

        <Alert
          color={health === 'healthy' ? 'green' : health === 'degraded' ? 'orange' : 'gray'}
          title={
            health === 'healthy'
              ? 'Monitoring healthy'
              : health === 'degraded'
                ? 'Monitoring degraded'
                : 'Monitoring status unknown'
          }
        >
          {board
            ? `The worker last beat ${board.health.heartbeatAgeSec ?? '?'}s ago${
                board.health.outageOpen ? ' · an outage is open' : ''
              }.`
            : 'Waiting for the first refresh.'}
        </Alert>

        <Card withBorder p="md">
          {board && board.rows.length > 0 ? (
            <Table.ScrollContainer minWidth={720}>
              <Table verticalSpacing="xs" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Traveller</Table.Th>
                    <Table.Th>Reach them at</Table.Th>
                    <Table.Th>Journey</Table.Th>
                    <Table.Th>Started</Table.Th>
                    <Table.Th>Expected</Table.Th>
                    <Table.Th>Last check-in</Table.Th>
                    <Table.Th>Next due</Table.Th>
                    <Table.Th>Flags</Table.Th>
                    <Table.Th>Undelivered</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {board.rows.map((row) => (
                    <Table.Tr key={row.journeyId}>
                      <Table.Td>{row.travellerName}</Table.Td>
                      <Table.Td>{row.travellerPhone}</Table.Td>
                      <Table.Td>
                        {row.startPoint} → {row.destination}
                      </Table.Td>
                      <Table.Td>{clockTime(row.startedAt)}</Table.Td>
                      <Table.Td>{clockTime(row.expectedArrival)}</Table.Td>
                      <Table.Td>{clockTime(row.lastCheckInAt)}</Table.Td>
                      <Table.Td>{clockTime(row.nextCheckInDueAt)}</Table.Td>
                      <Table.Td c={row.flaggedCount > 0 ? 'red' : 'dimmed'}>
                        {row.flaggedCount || '—'}
                      </Table.Td>
                      <Table.Td c={row.undeliveredAlertCount > 0 ? 'red' : 'dimmed'}>
                        {row.undeliveredAlertCount || '—'}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          ) : (
            <Text c="dimmed">
              {board ? 'No Journey is underway right now.' : 'Loading the board…'}
            </Text>
          )}
        </Card>

        <Group justify="flex-end">
          <Text size="xs" c="dimmed">
            Refreshes every 15 seconds · last success{' '}
            {lastRefreshAgeSec === null ? 'never' : `${lastRefreshAgeSec}s ago`}
          </Text>
        </Group>
      </Stack>
    </Container>
  );
}
