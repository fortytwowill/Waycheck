'use client';

import { Button, Card, Container, Group, Image, Indicator, Stack, Table, Text, Title, Tooltip } from '@mantine/core';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { BOARD_STALE_MESSAGE, boardHealth } from '@/server/domain/live-board';
import { ThemeToggle } from '@/components/theme-toggle';
import Link from 'next/link';

/**
 * The Live Board (`SPEC.md` Reliability 7): every Journey underway, refreshed
 * every 15 seconds by one scheduler that both the timer and the manual button
 * go through — a manual refresh clears the pending timer, fetches, and
 * restarts the countdown, exactly as a timed refresh would.
 */

const REFRESH_INTERVAL_SEC = 15;
const REFRESH_INTERVAL_MS = REFRESH_INTERVAL_SEC * 1000;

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

export function LiveBoardView({ canManage = false }: { canManage?: boolean }) {
  const [board, setBoard] = useState<BoardJson | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  const [lastRefreshFailed, setLastRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [secondsToRefresh, setSecondsToRefresh] = useState(REFRESH_INTERVAL_SEC);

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
      // One scheduler: every refresh (timed or manual) restarts the countdown
      // and the interval, so the two can never drift apart.
      setSecondsToRefresh(REFRESH_INTERVAL_SEC);
      clearInterval(timerRef.current);
      timerRef.current = setInterval(() => void refreshRef.current(), REFRESH_INTERVAL_MS);
    }
  }, []);

  // Stable identity for the interval; refresh reads it so the interval always
  // calls the latest refresh without a circular dependency. The mirror write
  // is external-system sync in an effect, not render work.
  const refreshRef = useRef(refresh);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // The first fetch runs from a timer callback, not the effect body; the
  // interval is the scheduler and the manual button restarts it — one system.
  useEffect(() => {
    timerRef.current = setInterval(() => void refreshRef.current(), REFRESH_INTERVAL_MS);
    const first = setTimeout(() => void refreshRef.current(), 0);
    return () => {
      clearInterval(timerRef.current);
      clearTimeout(first);
    };
  }, []);

  // Visible countdown between refreshes; ticks only — resets happen inside the
  // refresh itself, so timer and button share one scheduler.
  useEffect(() => {
    const ticker = setInterval(() => {
      setSecondsToRefresh((sec) => Math.max(0, sec - 1));
    }, 1000);
    return () => clearInterval(ticker);
  }, []);

  const manualRefresh = useCallback(() => {
    if (!refreshing) void refresh();
  }, [refreshing, refresh]);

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
            {canManage && (
              <Button
                variant="light"
                size="compact-sm"
                component={Link}
                href="/console/settings"
              >
                Settings
              </Button>
            )}
            <ThemeToggle />
          </Group>
        </Group>

        {/* Health status bar: flag left, worker beat right — same line as the
            countdown under the table. */}
        <Group justify="space-between" align="center" px="sm">
          <Group gap="xs" align="center">
            <Indicator
              color={health === 'healthy' ? 'green' : health === 'degraded' ? 'orange' : 'gray'}
              size={8}
            >
              <Text size="xs" fw={500}>
                {health === 'healthy'
                  ? 'Monitoring healthy'
                  : health === 'degraded'
                    ? 'Monitoring degraded'
                    : 'Monitoring status unknown'}
              </Text>
            </Indicator>
            {board?.health.outageOpen && (
              <Text size="xs" c="orange">
                · outage open
              </Text>
            )}
            {lastRefreshFailed && (
              <Text size="xs" c="red">
                · {BOARD_STALE_MESSAGE}
              </Text>
            )}
          </Group>
          <Group gap="xs" align="center">
            <Text size="xs" c="dimmed">refresh in {String(secondsToRefresh)}s</Text>
            <Text size="xs" c="dimmed">
              · worker last beat {String(board?.health.heartbeatAgeSec ?? '?')}s ago
            </Text>
          </Group>
        </Group>

        <Card withBorder p="md">
          <Group justify="space-between" align="center" mb="sm">
            <Text fw={500}>Underway Journeys</Text>
            <Tooltip label={`Refresh now — next auto-refresh in ${String(secondsToRefresh)}s`}>
              <Button
                variant="filled"
                color="blue"
                size="compact-sm"
                px={8}
                aria-label={`Refresh the board now; auto-refresh in ${String(secondsToRefresh)} seconds`}
                loading={refreshing}
                onClick={() => void manualRefresh()}
              >
                <RefreshCw size={14} />
              </Button>
            </Tooltip>
          </Group>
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
            {lastSuccessAt ? `last success ${clockTime(lastSuccessAt)}` : 'never succeeded'}
          </Text>
        </Group>
      </Stack>
    </Container>
  );
}
