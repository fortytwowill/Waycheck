'use client';

import { Alert, Button, Group, Modal, Stack, Text, Textarea, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useState } from 'react';

import { clockTime } from '@/components/clock-time';
import { MONITOR_NOTE_MAX_CHARS } from '@/server/config';

/**
 * A Monitor adds time to an underway Journey after agreeing a new arrival with
 * the Traveller. It applies at once; when it raises the Risk Score past the
 * threshold an Approver is also asked. Rendered only while open, with
 * `key={journeyId}`, so each Journey starts from an empty form.
 */

interface Props {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly travellerPhone: string;
  /** ISO instant the Journey is expected now, extensions counted. */
  readonly expectedArrival: string;
  readonly timeZone: string;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

interface ExtendedJson {
  readonly newArrival: string;
  readonly riskScoreAfter: number | null;
  readonly approval: { readonly state: string; readonly denialCause: string | null } | null;
}

export function ExtendArrivalDialog({
  journeyId,
  travellerName,
  travellerPhone,
  expectedArrival,
  timeZone,
  onClose,
  onDone,
}: Props) {
  const [arrival, setArrival] = useState('');
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setSending(true);
    setError(null);
    try {
      const response = await fetch(`/api/console/journeys/${journeyId}/extension`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ arrival, reason }),
      });
      if (response.status === 201) {
        const body = (await response.json()) as ExtendedJson;
        let message = `Arrival moved to ${clockTime(body.newArrival, timeZone)}.`;
        if (body.approval?.state === 'pending') {
          message += ` The Risk Score rose to ${String(body.riskScoreAfter)}, so an Approver has been asked.`;
        } else if (body.approval?.denialCause === 'no_approver') {
          message += ' It needs Approval, but no Approver is set up, so it is recorded as not approved.';
        }
        notifications.show({ color: 'green', message });
        onDone();
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? `The time could not be added (${String(response.status)}).`);
    } catch {
      setError('The time could not be added. Check your connection and try again.');
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal opened title={`Add time to ${travellerName}'s Journey`} onClose={onClose}>
      <Stack gap="md">
        <Text size="sm">
          Call {travellerName} on {travellerPhone} first and agree a new arrival time. Expected now
          at {clockTime(expectedArrival, timeZone)}.
        </Text>
        <TextInput
          type="time"
          label={`New expected arrival (${timeZone} time)`}
          required
          value={arrival}
          onChange={(event) => setArrival(event.currentTarget.value)}
        />
        <Textarea
          label={`Why does ${travellerName} need more time?`}
          required
          autosize
          minRows={3}
          maxLength={MONITOR_NOTE_MAX_CHARS}
          value={reason}
          onChange={(event) => setReason(event.currentTarget.value)}
        />
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={sending}
            disabled={arrival === '' || reason.trim() === ''}
            onClick={() => void submit()}
          >
            Add time
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
