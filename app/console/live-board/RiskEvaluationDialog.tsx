'use client';

import { Alert, Badge, Group, Loader, Modal, Stack, Table, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';

import { clockTime } from '@/components/clock-time';
import { RiskScoreBadge } from './RiskScore';

/**
 * A Traveller's risk evaluation (`docs/adr/0011`): what they texted, the points
 * each answer earned, and what the outside sources said for the record. The
 * sources never change the score. Rendered only while open, with
 * `key={journeyId}`, so opening another Traveller starts from a clean state.
 */

interface EvaluationRowJson {
  readonly factor: string;
  readonly label: string;
  readonly traveller: string;
  readonly points: number | null;
  /** Null when no outside source can answer the question. */
  readonly sources: readonly string[] | null;
  readonly flag: string | null;
}

interface EvaluationJson {
  readonly travellerName: string;
  readonly startPoint: string;
  readonly destination: string;
  readonly riskScore: number | null;
  readonly checkedAt: string | null;
  readonly rows: readonly EvaluationRowJson[];
}

type State =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'loaded'; readonly data: EvaluationJson };

interface Props {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly onClose: () => void;
}

export function RiskEvaluationDialog({ journeyId, travellerName, onClose }: Props) {
  const [state, setState] = useState<State>({ kind: 'loading' });

  // The first fetch runs from a timer callback, not the effect body.
  useEffect(() => {
    let cancelled = false;
    const first = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/console/journeys/${journeyId}/risk`, {
            cache: 'no-store',
          });
          if (!response.ok) throw new Error(`the evaluation answered ${String(response.status)}`);
          const data = (await response.json()) as EvaluationJson;
          if (!cancelled) setState({ kind: 'loaded', data });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'the evaluation could not load';
          if (!cancelled) setState({ kind: 'failed', message });
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(first);
    };
  }, [journeyId]);

  return (
    <Modal opened size="xl" title={`Risk evaluation — ${travellerName}`} onClose={onClose}>
      {state.kind === 'loading' && (
        <Group gap="xs">
          <Loader size="xs" />
          <Text size="sm">Loading the evaluation…</Text>
        </Group>
      )}

      {state.kind === 'failed' && (
        <Alert color="red" title="The evaluation could not load">
          {state.message}
        </Alert>
      )}

      {state.kind === 'loaded' && (
        <Stack gap="md">
          <Group gap="sm">
            <RiskScoreBadge score={state.data.riskScore} />
            <Text size="sm">
              {state.data.startPoint} → {state.data.destination}
            </Text>
          </Group>

          <Text size="xs" c="dimmed">
            {state.data.checkedAt
              ? `Points come only from the Traveller's answers. Outside sources were checked at ${clockTime(state.data.checkedAt)} for the record and do not change the score.`
              : "Points come only from the Traveller's answers. Outside sources were not checked for this Journey."}
          </Text>

          <Table.ScrollContainer minWidth={640} className="waycheck-rows">
            <Table verticalSpacing="xs" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Question</Table.Th>
                  <Table.Th>Traveller said</Table.Th>
                  <Table.Th>Points</Table.Th>
                  <Table.Th>Outside sources</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {state.data.rows.map((row) => (
                  <Table.Tr key={row.factor}>
                    <Table.Td>{row.label}</Table.Td>
                    <Table.Td data-label="Traveller said">{row.traveller}</Table.Td>
                    <Table.Td data-label="Points">{row.points ?? '—'}</Table.Td>
                    <Table.Td data-label="Outside sources">
                      {row.sources === null ? (
                        <Text size="sm" c="dimmed">
                          Only the Traveller can answer this.
                        </Text>
                      ) : (
                        <Stack gap={4}>
                          {row.sources.map((line, index) => (
                            <Text key={`${row.factor}-${String(index)}`} size="sm">
                              {line}
                            </Text>
                          ))}
                          {row.flag && (
                            <Badge
                              color="orange"
                              variant="light"
                              leftSection={<IconAlertTriangle size={12} />}
                            >
                              {row.flag}
                            </Badge>
                          )}
                        </Stack>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Stack>
      )}
    </Modal>
  );
}
