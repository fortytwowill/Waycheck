'use client';

import {
  ActionIcon,
  Anchor,
  Badge,
  Button,
  Card,
  Container,
  Group,
  Skeleton,
  Stack,
  Table,
  Text,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconReportSearch } from '@tabler/icons-react';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { clockTime } from '@/components/clock-time';
import { CloseJourneyDialog } from './CloseJourneyDialog';
import { ExtendArrivalDialog } from './ExtendArrivalDialog';
import { JourneyActionsMenu } from './JourneyActionsMenu';
import { ResolveIncidentDialog } from './ResolveIncidentDialog';
import { INCIDENT_TYPE_LABEL, type IncidentType } from '@/server/domain/incident';
import { JourneyTimelineDialog } from '@/components/journey-timeline-dialog';
import { RiskEvaluationDialog } from './RiskEvaluationDialog';
import { RiskScoreBadge, RiskScoreLegend } from './RiskScore';
import { BoardStatusIcon } from '@/components/board-status-icon';
import { ConsoleHeader } from '@/components/console-header';
import {
  BOARD_FETCH_TIMEOUT_SEC,
  BOARD_REFRESH_SEC,
  BOARD_STALE_AFTER_SEC,
  WATCHDOG_CHECK_WAIT_SEC,
} from '@/server/config';
import {
  BOARD_SIGNED_OUT_MESSAGE,
  BOARD_STALE_MESSAGE,
  boardStatus,
  isBoardStale,
  WATCHDOG_NO_ANSWER_MESSAGE,
  watchdogCountdown,
  watchdogRemaining,
} from '@/server/domain/live-board';
import Link from 'next/link';

const APPROVAL_BADGE: Readonly<Record<string, { label: string; color: string }>> = {
  pending: { label: 'Approval pending', color: 'yellow' },
  approved: { label: 'Approved', color: 'green' },
  denied: { label: 'Not approved', color: 'red' },
};

/** A withdrawn Approval, and none at all, show no badge. */
function approvalBadge(state: string | null): { label: string; color: string } | undefined {
  return state === null ? undefined : APPROVAL_BADGE[state];
}

/**
 * The Live Board (`SPEC.md` Reliability 7): every Journey underway, reloaded
 * every 15 seconds by one scheduler that both the timer and the manual button
 * go through: a refresh clears the pending timer, fetches, and restarts the
 * interval. The manual button also asks the Watchdog to check now (POST) and
 * waits for it, so the visible countdown, which is the Watchdog's, restarts
 * because a check really happened. The countdown and the data's age come from
 * the server's numbers and elapsed time, never from a decrementing counter.
 */

const BOARD_REFRESH_MS = BOARD_REFRESH_SEC * 1000;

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
  readonly acknowledgedCount: number;
  readonly undeliveredAlertCount: number;
  readonly riskScore: number | null;
  readonly extensionCount: number;
  readonly approvalState: 'pending' | 'approved' | 'denied' | 'withdrawn' | null;
  readonly incidentOpen: boolean;
  readonly incidentType: string | null;
}

interface BoardJson {
  readonly rows: readonly BoardRowJson[];
  readonly health: {
    readonly heartbeatAgeSec: number | null;
    readonly outageOpen: boolean;
    readonly outageSince: string | null;
    readonly watchdogNextCheckInSec: number | null;
    readonly watchdogIntervalSec: number;
    readonly messagingDown: boolean;
    readonly messagingDetail: string | null;
    readonly messagingSince: string | null;
  };
  readonly readAt: string;
  /** Present on a manual refresh: whether the Watchdog answered the check request in time. */
  readonly watchdogAnswered?: boolean;
}

type RefreshKind = 'timed' | 'manual';

export function LiveBoardView({
  canManage = false,
  canAct = false,
  timeZone,
}: {
  canManage?: boolean;
  canAct?: boolean;
  timeZone: string;
}) {
  const [board, setBoard] = useState<BoardJson | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  const [lastRefreshFailed, setLastRefreshFailed] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [action, setAction] = useState<{
    readonly kind: 'timeline' | 'extend' | 'close' | 'incident';
    readonly row: BoardRowJson;
  } | null>(null);
  const [evaluating, setEvaluating] = useState<{
    readonly journeyId: string;
    readonly travellerName: string;
  } | null>(null);
  // What the one-second ticker shows: the Watchdog's countdown and the age of
  // the data, both recomputed from elapsed time since the last answer.
  const [tick, setTick] = useState<{ watchdogSec: number | null; ageSec: number }>({
    watchdogSec: null,
    ageSec: 0,
  });
  const inFlightRef = useRef(false);
  // performance.now() at the last success, and the server's countdown at that moment.
  const receivedAtRef = useRef<number | null>(null);
  const watchdogBaseRef = useRef<number | null>(null);
  // One reload per overdue Watchdog check, so a dead Watchdog is not polled every second.
  const reloadTriggeredRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const refresh = useCallback(async (kind: RefreshKind) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setRefreshing(true);
    try {
      // A manual refresh also waits for the Watchdog to answer, so it gets longer.
      const timeoutSec =
        BOARD_FETCH_TIMEOUT_SEC + (kind === 'manual' ? WATCHDOG_CHECK_WAIT_SEC : 0);
      const response = await fetch('/api/console/live-board', {
        method: kind === 'manual' ? 'POST' : 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutSec * 1000),
      });
      if (response.status === 401) setSignedOut(true);
      if (!response.ok) throw new Error(`the board answered ${String(response.status)}`);
      const data = (await response.json()) as BoardJson;
      const base = data.health.watchdogNextCheckInSec;
      setBoard(data);
      setLastSuccessAt(data.readAt);
      setLastRefreshFailed(false);
      setSignedOut(false);
      receivedAtRef.current = performance.now();
      watchdogBaseRef.current = base;
      if (base === null || base > -2) reloadTriggeredRef.current = false;
      setTick({ watchdogSec: base, ageSec: 0 });
      if (kind === 'manual' && data.watchdogAnswered === false) {
        notifications.show({ color: 'yellow', message: WATCHDOG_NO_ANSWER_MESSAGE });
      }
    } catch {
      // A failed refresh turns the board stale however recent the last success
      // was: the failure is what the viewer needs to know about.
      setLastRefreshFailed(true);
    } finally {
      inFlightRef.current = false;
      setRefreshing(false);
      // One scheduler: every refresh (timed or manual) restarts the interval,
      // so a manual refresh and the timer can never drift apart.
      clearInterval(timerRef.current);
      timerRef.current = setInterval(() => void refreshRef.current('timed'), BOARD_REFRESH_MS);
    }
  }, []);

  // Stable identity for the interval; refresh reads it so the interval always
  // calls the latest refresh without a circular dependency. The mirror write
  // is external-system sync in an effect, not render work.
  const refreshRef = useRef(refresh);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // The first fetch runs from a timer callback, not the effect body; the
  // interval is the scheduler and the manual button restarts it: one system.
  useEffect(() => {
    timerRef.current = setInterval(() => void refreshRef.current('timed'), BOARD_REFRESH_MS);
    const first = setTimeout(() => void refreshRef.current('timed'), 0);
    return () => {
      clearInterval(timerRef.current);
      clearTimeout(first);
    };
  }, []);

  // A Monitor says they are calling about this Journey's flagged Check-ins.
  const acknowledge = async (row: BoardRowJson) => {
    try {
      const response = await fetch(`/api/console/journeys/${row.journeyId}/acknowledge`, {
        method: 'POST',
        cache: 'no-store',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        notifications.show({
          color: 'red',
          message: body.error ?? `Could not acknowledge (${String(response.status)}).`,
        });
        return;
      }
      const body = (await response.json().catch(() => ({}))) as {
        acknowledged?: number;
        alreadyAcknowledged?: boolean;
      };
      notifications.show({
        color: body.alreadyAcknowledged ? 'yellow' : 'green',
        message: body.alreadyAcknowledged
          ? `${row.travellerName}: already acknowledged.`
          : `Acknowledged: ${row.travellerName} is being called.`,
      });
      void refreshRef.current('timed');
    } catch {
      notifications.show({ color: 'red', message: 'Could not acknowledge. Check your connection and try again.' });
    }
  };

  // Once a second: the Watchdog countdown and the age of the data, both from
  // elapsed time (a throttled background tab does not freeze them). Two
  // seconds after a check was due, reload so the countdown restarts from the
  // Watchdog's new check instead of waiting for the next refresh.
  useEffect(() => {
    const ticker = setInterval(() => {
      const receivedAt = receivedAtRef.current;
      if (receivedAt === null) return;
      const elapsedMs = performance.now() - receivedAt;
      const base = watchdogBaseRef.current;
      const watchdogSec = base === null ? null : watchdogRemaining(base, elapsedMs);
      setTick({ watchdogSec, ageSec: Math.floor(elapsedMs / 1000) });
      if (watchdogSec !== null && watchdogSec <= -2 && !reloadTriggeredRef.current) {
        reloadTriggeredRef.current = true;
        void refreshRef.current('timed');
      }
    }, 1000);
    return () => clearInterval(ticker);
  }, []);

  // A hidden tab throttles its timers, so what it shows may be old. Reload the
  // moment it is looked at again.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshRef.current('timed');
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const stale = board !== null && isBoardStale({ lastRefreshAgeSec: tick.ageSec, lastRefreshFailed });

  // null until the first answer: no verdict is better than a wrong one.
  const status =
    board || lastRefreshFailed
      ? boardStatus({
          heartbeatAgeSec: board?.health.heartbeatAgeSec ?? null,
          staleAfterSec: BOARD_STALE_AFTER_SEC,
          outageOpen: board?.health.outageOpen ?? false,
          messagingDown: board?.health.messagingDown ?? false,
          lastRefreshFailed: lastRefreshFailed || stale,
        })
      : null;

  const countdown = board ? watchdogCountdown(tick.watchdogSec, board.health.watchdogIntervalSec) : null;

  return (
    <Container size="lg" py="xl">
      <Stack gap="md">
        <ConsoleHeader
          title="Live Board"
          links={[
            { href: '/console/reports', label: 'Reports' },
            { href: '/console/travellers', label: 'Travellers' },
            ...(canManage ? [{ href: '/console/settings', label: 'Settings' }] : []),
          ]}
        />

        {/* Health status bar: flag left, worker beat right — same line as the
            countdown under the table. */}
        <Group justify="space-between" align="center" px="sm">
          <Group gap="xs" align="center" role="status">
            {status ? <BoardStatusIcon status={status} /> : <Skeleton circle height={16} />}
            <Text size="xs" fw={500}>Monitoring Health</Text>
            {board?.health.outageOpen && (
              <Text size="xs" c="red">
                · outage open
              </Text>
            )}
            {board?.health.messagingDown && (
              <Text size="xs" c="red">
                · messaging is down: Journeys cannot start. {board.health.messagingDetail}
              </Text>
            )}
            {(lastRefreshFailed || stale) && (
              <Text size="xs" c="red">
                · {BOARD_STALE_MESSAGE}
              </Text>
            )}
            {signedOut && (
              <>
                <Text size="xs" c="red">
                  · {BOARD_SIGNED_OUT_MESSAGE}
                </Text>
                <Anchor component={Link} href="/sign-in" size="xs">
                  Sign in again
                </Anchor>
              </>
            )}
          </Group>
          <Group gap="xs" align="center">
            {countdown && (
              <Text size="xs" c={countdown.late ? 'red' : 'dimmed'}>
                {countdown.text}
              </Text>
            )}
            {lastSuccessAt && (
              <Text size="xs" c="dimmed">
                · Last updated {clockTime(lastSuccessAt)}
              </Text>
            )}
          </Group>
        </Group>

        <Card withBorder p="md">
          <Group justify="space-between" align="center" mb="sm">
            <Text component="h2" fw={500}>Underway Journeys</Text>
            <Tooltip label="Refresh now">
              <Button
                variant="filled"
                color="blue"
                size="compact-sm"
                px={8}
                aria-label="Refresh the board now"
                loading={refreshing}
                onClick={() => void refresh('manual')}
              >
                <RefreshCw size={14} />
              </Button>
            </Tooltip>
          </Group>
          {board && board.rows.length > 0 ? (
            <Stack gap="sm">
              <Table.ScrollContainer minWidth={820} className="waycheck-rows">
                <Table verticalSpacing="xs" highlightOnHover>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Traveller</Table.Th>
                      <Table.Th>Reach them at</Table.Th>
                      <Table.Th>Journey</Table.Th>
                      <Table.Th>Risk</Table.Th>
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
                        <Table.Td>
                          <Group gap="xs" justify="space-between" wrap="nowrap">
                            <Text size="sm">{row.travellerName}</Text>
                            <Group gap={2} wrap="nowrap">
                              <Tooltip label="Risk evaluation">
                                <ActionIcon
                                  variant="subtle"
                                  size="sm"
                                  aria-label={`Open the risk evaluation for ${row.travellerName}`}
                                  onClick={() =>
                                    setEvaluating({
                                      journeyId: row.journeyId,
                                      travellerName: row.travellerName,
                                    })
                                  }
                                >
                                  <IconReportSearch size={16} />
                                </ActionIcon>
                              </Tooltip>
                              <JourneyActionsMenu
                                travellerName={row.travellerName}
                                canAct={canAct}
                                canAcknowledge={row.flaggedCount > 0}
                                onTimeline={() => setAction({ kind: 'timeline', row })}
                                onAcknowledge={() => void acknowledge(row)}
                                onExtend={() => setAction({ kind: 'extend', row })}
                                onClose={() => setAction({ kind: 'close', row })}
                                canResolveIncident={row.incidentOpen}
                                onResolveIncident={() => setAction({ kind: 'incident', row })}
                              />
                            </Group>
                          </Group>
                        </Table.Td>
                        <Table.Td data-label="Reach them at">{row.travellerPhone}</Table.Td>
                        <Table.Td data-label="Journey">
                          {row.startPoint} → {row.destination}
                        </Table.Td>
                        <Table.Td data-label="Risk">
                          <RiskScoreBadge score={row.riskScore} />
                        </Table.Td>
                        <Table.Td data-label="Started">{clockTime(row.startedAt)}</Table.Td>
                        <Table.Td data-label="Expected">
                          <Group gap={6} wrap="nowrap">
                            <Text size="sm">{clockTime(row.expectedArrival, timeZone)}</Text>
                            {row.extensionCount > 0 && (
                              <Badge size="xs" color="blue" variant="light">
                                Extended
                              </Badge>
                            )}
                            {approvalBadge(row.approvalState) && (
                              <Badge size="xs" variant="light" color={approvalBadge(row.approvalState)?.color ?? 'gray'}>
                                {approvalBadge(row.approvalState)?.label}
                              </Badge>
                            )}
                          </Group>
                        </Table.Td>
                        <Table.Td data-label="Last check-in">{clockTime(row.lastCheckInAt)}</Table.Td>
                        <Table.Td data-label="Next due">{clockTime(row.nextCheckInDueAt)}</Table.Td>
                        <Table.Td data-label="Flags">
                          <Group gap={6} wrap="nowrap">
                            <Text size="sm" c={row.flaggedCount > 0 ? 'red' : 'dimmed'}>
                              {row.flaggedCount || '—'}
                            </Text>
                            {row.acknowledgedCount > 0 && (
                              <Badge size="xs" color="yellow" variant="light">
                                Acknowledged
                              </Badge>
                            )}
                            {row.incidentOpen && (
                              <Badge size="xs" color="red" variant="filled">
                                Incident:{' '}
                                {row.incidentType
                                  ? (INCIDENT_TYPE_LABEL[row.incidentType as IncidentType] ?? row.incidentType)
                                  : 'type not given'}
                              </Badge>
                            )}
                          </Group>
                        </Table.Td>
                        <Table.Td data-label="Undelivered" c={row.undeliveredAlertCount > 0 ? 'red' : 'dimmed'}>
                          {row.undeliveredAlertCount || '—'}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
              <RiskScoreLegend />
            </Stack>
          ) : (
            <Text c="dimmed">
              {board
                ? 'No Journey is underway right now.'
                : lastRefreshFailed
                  ? 'The board could not be loaded.'
                  : 'Loading the board…'}
            </Text>
          )}
        </Card>

        {evaluating && (
          <RiskEvaluationDialog
            key={evaluating.journeyId}
            journeyId={evaluating.journeyId}
            travellerName={evaluating.travellerName}
            onClose={() => setEvaluating(null)}
          />
        )}
        {action?.kind === 'timeline' && (
          <JourneyTimelineDialog
            key={action.row.journeyId}
            journeyId={action.row.journeyId}
            travellerName={action.row.travellerName}
            onClose={() => setAction(null)}
          />
        )}
        {action?.kind === 'extend' && (
          <ExtendArrivalDialog
            key={action.row.journeyId}
            journeyId={action.row.journeyId}
            travellerName={action.row.travellerName}
            travellerPhone={action.row.travellerPhone}
            expectedArrival={action.row.expectedArrival}
            timeZone={timeZone}
            onClose={() => setAction(null)}
            onDone={() => {
              setAction(null);
              void refreshRef.current('timed');
            }}
          />
        )}
        {action?.kind === 'close' && (
          <CloseJourneyDialog
            key={action.row.journeyId}
            journeyId={action.row.journeyId}
            travellerName={action.row.travellerName}
            travellerPhone={action.row.travellerPhone}
            onClose={() => setAction(null)}
            onDone={() => {
              setAction(null);
              void refreshRef.current('timed');
            }}
          />
        )}
        {action?.kind === 'incident' && (
          <ResolveIncidentDialog
            key={action.row.journeyId}
            journeyId={action.row.journeyId}
            travellerName={action.row.travellerName}
            onClose={() => setAction(null)}
            onDone={() => {
              setAction(null);
              void refreshRef.current('timed');
            }}
          />
        )}
      </Stack>
    </Container>
  );
}
