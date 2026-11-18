'use client';

import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Container,
  Flex,
  Group,
  Skeleton,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { IconFileSpreadsheet, IconTimeline } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';

import { clockDateTime } from '@/components/clock-time';
import { ConsoleHeader } from '@/components/console-header';
import { JourneyTimelineDialog } from '@/components/journey-timeline-dialog';
import { RiskScoreBadge } from '../live-board/RiskScore';

/**
 * The Reports screen (`GLOSSARY.md`: Report): finished Journeys of the Company in
 * a period, with totals, a table, a per-Journey timeline and the workbook.
 * The server cuts the period at the Company's local midnight; this page only
 * holds the two dates and asks again when either changes.
 */

interface RowJson {
  readonly journeyId: string;
  readonly declaredAt: string;
  readonly travellerName: string;
  readonly startPoint: string | null;
  readonly destination: string | null;
  readonly outcome: 'arrived' | 'monitor_closed' | 'cancelled' | 'expired' | null;
  readonly outcomeLabel: string;
  readonly checkInsTotal: number;
  readonly checkInsConfirmed: number;
  readonly checkInsFlagged: number;
  readonly extensionCount: number;
  readonly riskScore: number | null;
  readonly endedAt: string | null;
}

interface TotalsJson {
  readonly journeys: number;
  readonly arrived: number;
  readonly monitorClosed: number;
  readonly cancelled: number;
  readonly expired: number;
  readonly checkInsTotal: number;
  readonly checkInsConfirmed: number;
  readonly checkInsFlagged: number;
  readonly undelivered: number;
  readonly extensions: number;
  readonly approvalsApproved: number;
  readonly approvalsDenied: number;
  readonly approvalsPending: number;
}

interface ReportJson {
  readonly bounds: { readonly earliest: string | null; readonly latest: string | null };
  readonly totals: TotalsJson;
  readonly rows: readonly RowJson[];
  readonly totalRows: number;
}

type State =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'loaded'; readonly data: ReportJson };

const OUTCOME_COLOUR: Record<string, string> = {
  arrived: 'green',
  monitor_closed: 'blue',
  cancelled: 'gray',
  expired: 'orange',
};

function Total({ label, value }: { label: string; value: string }) {
  return (
    <Card withBorder p="sm">
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text fw={600} size="lg">
        {value}
      </Text>
    </Card>
  );
}

export function ReportsView() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [timeline, setTimeline] = useState<{ journeyId: string; travellerName: string } | null>(null);

  const query = new URLSearchParams({ from, to }).toString();

  // The fetch runs from a timer callback, not the effect body.
  useEffect(() => {
    let cancelled = false;
    const first = setTimeout(() => {
      setState({ kind: 'loading' });
      void (async () => {
        try {
          const response = await fetch(`/api/console/reports?${query}`, { cache: 'no-store' });
          const body = (await response.json()) as ReportJson & { error?: string };
          if (!response.ok) throw new Error(body.error ?? `the Report answered ${String(response.status)}`);
          if (!cancelled) setState({ kind: 'loaded', data: body });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'the Report could not load';
          if (!cancelled) setState({ kind: 'failed', message });
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(first);
    };
  }, [query, attempt]);

  const bounds = state.kind === 'loaded' ? state.data.bounds : null;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return (
    <Container size="lg" py="xl">
      <Stack gap="md">
        <ConsoleHeader
          title="Reports"
          links={[
            { href: '/console/live-board', label: 'Live Board' },
            { href: '/console/travellers', label: 'Travellers' },
          ]}
        />

        <Card withBorder p="md">
          <Flex
            direction={{ base: 'column', sm: 'row' }}
            align={{ base: 'stretch', sm: 'flex-end' }}
            gap="sm"
            wrap="wrap"
          >
            <TextInput
              type="date"
              label="From"
              value={from}
              min={bounds?.earliest ?? undefined}
              max={to || (bounds?.latest ?? undefined)}
              onChange={(event) => setFrom(event.currentTarget.value)}
            />
            <TextInput
              type="date"
              label="To"
              value={to}
              min={from || (bounds?.earliest ?? undefined)}
              max={bounds?.latest ?? undefined}
              onChange={(event) => setTo(event.currentTarget.value)}
            />
            <Button
              variant="default"
              onClick={() => {
                setFrom('');
                setTo('');
              }}
            >
              All dates
            </Button>
            <Button
              component="a"
              href={`/api/console/reports/workbook?${query}`}
              download
              leftSection={<IconFileSpreadsheet size={16} />}
            >
              Download workbook
            </Button>
          </Flex>
          {bounds && (
            <Text size="xs" c="dimmed" mt="xs">
              {bounds.earliest && bounds.latest
                ? `Available records: ${bounds.earliest} to ${bounds.latest}`
                : 'No finished Journeys yet.'}
            </Text>
          )}
        </Card>

        {state.kind === 'loading' && <Skeleton height={160} />}

        {state.kind === 'failed' && (
          <Alert color="red" title="The Report could not load">
            <Group gap="sm">
              <Text size="sm">{state.message}</Text>
              <Button size="compact-sm" variant="light" onClick={retry}>
                Retry
              </Button>
            </Group>
          </Alert>
        )}

        {state.kind === 'loaded' && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
              <Total label="Journeys" value={String(state.data.totals.journeys)} />
              <Total label="Arrived" value={String(state.data.totals.arrived)} />
              <Total label="Closed by Monitor" value={String(state.data.totals.monitorClosed)} />
              <Total label="Cancelled" value={String(state.data.totals.cancelled)} />
              <Total label="Expired" value={String(state.data.totals.expired)} />
              <Total
                label="Check-ins confirmed"
                value={`${String(state.data.totals.checkInsConfirmed)} of ${String(state.data.totals.checkInsTotal)}`}
              />
              <Total label="Flagged Check-ins" value={String(state.data.totals.checkInsFlagged)} />
              <Total label="Undelivered messages" value={String(state.data.totals.undelivered)} />
              <Total label="Arrival Extensions" value={String(state.data.totals.extensions)} />
              <Total
                label="Approvals (approved / denied / pending)"
                value={`${String(state.data.totals.approvalsApproved)} / ${String(state.data.totals.approvalsDenied)} / ${String(state.data.totals.approvalsPending)}`}
              />
            </SimpleGrid>

            <Card withBorder p="md">
              {state.data.rows.length === 0 ? (
                <Text c="dimmed">No finished Journeys in this period.</Text>
              ) : (
                <Stack gap="sm">
                  <Table.ScrollContainer minWidth={820} className="waycheck-rows">
                    <Table verticalSpacing="xs" highlightOnHover>
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>Declared</Table.Th>
                          <Table.Th>Traveller</Table.Th>
                          <Table.Th>Journey</Table.Th>
                          <Table.Th>Outcome</Table.Th>
                          <Table.Th>Check-ins</Table.Th>
                          <Table.Th>Extensions</Table.Th>
                          <Table.Th>Risk</Table.Th>
                          <Table.Th>Ended</Table.Th>
                          <Table.Th />
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {state.data.rows.map((row) => (
                          <Table.Tr key={row.journeyId}>
                            <Table.Td data-label="Declared">{clockDateTime(row.declaredAt)}</Table.Td>
                            <Table.Td data-label="Traveller">{row.travellerName}</Table.Td>
                            <Table.Td data-label="Journey">
                              {row.startPoint && row.destination
                                ? `${row.startPoint} → ${row.destination}`
                                : '—'}
                            </Table.Td>
                            <Table.Td data-label="Outcome">
                              <Badge variant="light" color={OUTCOME_COLOUR[row.outcome ?? ''] ?? 'gray'}>
                                {row.outcomeLabel}
                              </Badge>
                            </Table.Td>
                            <Table.Td data-label="Check-ins">
                              {/* One element: on a phone each child of a labelled cell is laid out on its own. */}
                              <span>
                                {String(row.checkInsConfirmed)}/{String(row.checkInsTotal)}
                                {row.checkInsFlagged > 0 && (
                                  <Text span c="red">
                                    {' '}
                                    · {String(row.checkInsFlagged)} flagged
                                  </Text>
                                )}
                              </span>
                            </Table.Td>
                            <Table.Td data-label="Extensions">{row.extensionCount || '—'}</Table.Td>
                            <Table.Td data-label="Risk">
                              <RiskScoreBadge score={row.riskScore} />
                            </Table.Td>
                            <Table.Td data-label="Ended">{clockDateTime(row.endedAt)}</Table.Td>
                            <Table.Td data-label="Timeline">
                              <Tooltip label="Timeline">
                                <ActionIcon
                                  variant="subtle"
                                  size="sm"
                                  aria-label={`Open the timeline for ${row.travellerName}`}
                                  onClick={() =>
                                    setTimeline({
                                      journeyId: row.journeyId,
                                      travellerName: row.travellerName,
                                    })
                                  }
                                >
                                  <IconTimeline size={16} />
                                </ActionIcon>
                              </Tooltip>
                            </Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                  {state.data.totalRows > state.data.rows.length && (
                    <Text size="xs" c="dimmed">
                      Showing the newest {String(state.data.rows.length)} of{' '}
                      {String(state.data.totalRows)}. The workbook has all of them.
                    </Text>
                  )}
                </Stack>
              )}
            </Card>
          </>
        )}

        {timeline && (
          <JourneyTimelineDialog
            key={timeline.journeyId}
            journeyId={timeline.journeyId}
            travellerName={timeline.travellerName}
            onClose={() => setTimeline(null)}
          />
        )}
      </Stack>
    </Container>
  );
}
