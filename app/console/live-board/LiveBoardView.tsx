'use client';

import { Alert, Button, Card, Container, Group, Image, Stack, Table, Text, Title, Tooltip } from '@mantine/core';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { BOARD_STALE_MESSAGE, boardHealth } from '@/server/domain/live-board';
import { ThemeToggle } from '@/components/theme-toggle';

/**
 * The Live Board (`SPEC.md` Reliability 7): every Journey underway, refreshed
 * every 15 seconds, with truthful staleness and worker-health banners. The
 * health rule is the tested pure function in `src/server/domain/live-board.ts`;
 * staleness here is failure-driven (a failed refresh turns the board grey),
 * because successes land every 15 seconds by construction. Invariant 6: no
 * ambient clock — displayed ages come from the server's own timestamps.
 */

const REFRESH_INTERVAL_MS = 15_000;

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
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function LiveBoardView() {
  const [board, setBoard] = useState<BoardJson | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  const [lastRefreshFailed, setLastRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const response = await fetch('/api/console/live-board', { cache: 'no-store' });
      if (!response.ok) throw new Error(`the board answered ${response.status}`);
      const data = (await response.json()) as BoardJson;
      setBoard(data);
      setLastSuccessAt(data.readAt);
      setLastRefreshFailed(false);
    } catch {
      // A failed refresh turns the board stale however recent the last success
      // was — the failure is what the viewer needs to know about.
      setLastRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let stopped = false;
    const tick = () => {
      if (!stopped) void refresh();
    };
    // The first fetch runs from a timer callback, not the effect body.
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, REFRESH_INTERVAL_MS);
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  const health = board
    ? boardHealth({
        heartbeatAgeSec: board.health.heartbeatAgeSec,
        staleAfterSec: 60,
        outageOpen: board.health.outageOpen,
      })
    : 'unknown';

  return (
    <Container size="lg" py="xl">
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <Group gap="sm" align="center">
            <Image
              src="/icon.png"
              alt="Waycheck"
              width={36}
              height={36}
              fit="contain"
              radius="sm"
            />
            <Title order={2}>Live Board</Title>
          </Group>
          <Group gap="sm">
            <ThemeToggle />
            <Tooltip label="Refresh now">
              <Button
                variant="default"
                size="compact-sm"
                aria-label="Refresh the Live Board now"
                leftSection={<RefreshCw size={14} />}
                loading={refreshing}
                onClick={() => void refresh()}
              >
                Refresh
              </Button>
            </Tooltip>
          </Group>
        </Group>

        {lastRefreshFailed && (
          <Alert color="gray" title={BOARD_STALE_MESSAGE}>
            The last refresh failed. The next attempt is in 15 seconds.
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
            Refreshes every 15 seconds
            {lastSuccessAt ? ` · last success ${clockTime(lastSuccessAt)}` : ' · never succeeded'}
          </Text>
        </Group>
      </Stack>
    </Container>
  );
}
