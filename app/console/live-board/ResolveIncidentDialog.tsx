'use client';

import { Alert, Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useState } from 'react';

import { MONITOR_NOTE_MAX_CHARS } from '@/server/config';

/**
 * A Monitor resolves an open Incident after calling the Traveller (`docs/adr/0015`).
 * Resume lets the Journey run on; Close ends it. The note is mandatory and kept on
 * the Incident for the record. Rendered only while open, with `key={journeyId}`, so
 * each Journey starts from an empty form.
 */

interface Props {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

type Outcome = 'resume' | 'close';

export function ResolveIncidentDialog({ journeyId, travellerName, onClose, onDone }: Props) {
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(outcome: Outcome) {
    setSending(outcome);
    setError(null);
    try {
      const response = await fetch(`/api/console/journeys/${journeyId}/incident`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note, outcome }),
      });
      if (response.ok) {
        const body = (await response.json().catch(() => ({}))) as { outcome?: string; skipped?: number };
        notifications.show({
          color: 'green',
          message:
            body.outcome === 'closed'
              ? `${travellerName}'s Journey is closed.`
              : `${travellerName}'s Journey continues. ${String(body.skipped ?? 0)} Check-in(s) skipped.`,
        });
        onDone();
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? `The Incident could not be resolved (${String(response.status)}).`);
    } catch {
      setError('The Incident could not be resolved. Check your connection and try again.');
    } finally {
      setSending(null);
    }
  }

  const blank = note.trim() === '';

  return (
    <Modal opened title={`Resolve ${travellerName}'s Incident`} onClose={onClose}>
      <Stack gap="md">
        <Text size="sm">
          Call {travellerName} first. Resume the Journey once they are safe and carrying on, so
          Check-ins restart. Close the Journey only if they will not continue.
        </Text>
        <Textarea
          label={`What did ${travellerName} tell you on the call?`}
          required
          autosize
          minRows={3}
          maxLength={MONITOR_NOTE_MAX_CHARS}
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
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
            color="red"
            variant="outline"
            loading={sending === 'close'}
            disabled={blank || sending !== null}
            onClick={() => void submit('close')}
          >
            Close Journey
          </Button>
          <Button
            loading={sending === 'resume'}
            disabled={blank || sending !== null}
            onClick={() => void submit('resume')}
          >
            Resume Journey
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
