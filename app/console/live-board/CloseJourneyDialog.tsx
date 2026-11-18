'use client';

import { Alert, Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useState } from 'react';

import { MONITOR_NOTE_MAX_CHARS } from '@/server/config';

/**
 * A Monitor closes a Journey after calling the Traveller and hearing they have
 * arrived. The note is mandatory and kept for the Report. Rendered only while
 * open, with `key={journeyId}`, so each Journey starts from an empty form.
 */

interface Props {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

export function CloseJourneyDialog({ journeyId, travellerName, travellerPhone, onClose, onDone }: Props) {
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setSending(true);
    setError(null);
    try {
      const response = await fetch(`/api/console/journeys/${journeyId}/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note }),
      });
      if (response.ok) {
        notifications.show({ color: 'green', message: `${travellerName}'s Journey is closed.` });
        onDone();
        return;
      }
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? `The Journey could not be closed (${String(response.status)}).`);
    } catch {
      setError('The Journey could not be closed. Check your connection and try again.');
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal opened title={`Close ${travellerName}'s Journey`} onClose={onClose}>
      <Stack gap="md">
        <Text size="sm">
          Call {travellerName} on {travellerPhone} first. Close the Journey only once they confirm
          they have arrived safely. Waycheck then stops watching for them and texts them that the
          Journey is closed.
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
          <Button color="red" loading={sending} disabled={note.trim() === ''} onClick={() => void submit()}>
            Close Journey
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
