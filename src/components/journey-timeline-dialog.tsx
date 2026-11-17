'use client';

import { Alert, Badge, Group, Loader, Modal, Stack, Text, Timeline } from '@mantine/core';
import { useEffect, useState } from 'react';

import { clockDateTime } from './clock-time';

/**
 * One Journey's story in time order (`GET /api/console/journeys/:id`): what the
 * Traveller said, each Check-in, every Arrival Extension and Approval, every
 * text and call, and how it ended. Rendered only while open, with
 * `key={journeyId}`, so opening another Journey starts from a clean state.
 */

type Tone = 'neutral' | 'good' | 'warning' | 'alert';

interface TimelineEntryJson {
  readonly at: string;
  readonly title: string;
  readonly detail: string | null;
  readonly status: string | null;
  readonly tone: Tone;
}

interface JourneyJson {
  readonly startPoint: string | null;
  readonly destination: string | null;
  readonly state: string;
  readonly outcomeLabel: string;
  readonly declaredAt: string | null;
  readonly endedAt: string | null;
  readonly riskScore: number | null;
  readonly emergencyContact: { readonly name: string; readonly phone: string; readonly relationship: string } | null;
  readonly timeline: readonly TimelineEntryJson[];
}

type State =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'loaded'; readonly data: JourneyJson };

const TONE_COLOUR: Record<Tone, string> = {
  good: 'green',
  warning: 'yellow',
  alert: 'red',
  neutral: 'gray',
};

interface Props {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly onClose: () => void;
}

export function JourneyTimelineDialog({ journeyId, travellerName, onClose }: Props) {
  const [state, setState] = useState<State>({ kind: 'loading' });

  // The first fetch runs from a timer callback, not the effect body.
  useEffect(() => {
    let cancelled = false;
    const first = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(`/api/console/journeys/${journeyId}`, { cache: 'no-store' });
          if (!response.ok) throw new Error(`the timeline answered ${String(response.status)}`);
          const data = (await response.json()) as JourneyJson;
          if (!cancelled) setState({ kind: 'loaded', data });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'the timeline could not load';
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
    <Modal opened size="xl" title={`Timeline — ${travellerName}`} onClose={onClose}>
      {state.kind === 'loading' && (
        <Group gap="xs">
          <Loader size="xs" />
          <Text size="sm">Loading the timeline…</Text>
        </Group>
      )}

      {state.kind === 'failed' && (
        <Alert color="red" title="The timeline could not load">
          {state.message}
        </Alert>
      )}

      {state.kind === 'loaded' && (
        <Stack gap="md">
          <Group gap="sm" wrap="wrap">
            <Text size="sm">
              {state.data.startPoint ?? '—'} → {state.data.destination ?? '—'}
            </Text>
            <Badge variant="light">{state.data.outcomeLabel}</Badge>
            <Text size="xs" c="dimmed">
              Declared {clockDateTime(state.data.declaredAt)}
              {state.data.endedAt ? ` · Ended ${clockDateTime(state.data.endedAt)}` : ''}
              {state.data.riskScore !== null ? ` · Risk ${String(state.data.riskScore)}` : ''}
            </Text>
          </Group>

          {state.data.emergencyContact && (
            <Text size="sm">
              {`Emergency contact: ${state.data.emergencyContact.name} (${state.data.emergencyContact.relationship}), ${state.data.emergencyContact.phone}`}
            </Text>
          )}

          <Timeline bulletSize={16} lineWidth={2}>
            {state.data.timeline.map((entry, index) => (
              <Timeline.Item key={`${entry.at}-${String(index)}`} color={TONE_COLOUR[entry.tone]}>
                <Group gap="xs" wrap="wrap">
                  <Text size="sm" fw={500}>
                    {entry.title}
                  </Text>
                  {entry.status && (
                    <Badge size="xs" variant="outline">
                      {entry.status}
                    </Badge>
                  )}
                </Group>
                <Text size="xs" c="dimmed">
                  {clockDateTime(entry.at)}
                </Text>
                {entry.detail && (
                  <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                    {entry.detail}
                  </Text>
                )}
              </Timeline.Item>
            ))}
          </Timeline>
        </Stack>
      )}
    </Modal>
  );
}
