'use client';

import { Alert, Button, Group, Modal, Stack, Text, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useState, type FormEvent } from 'react';

import type { TravellerJson } from './types';

/** An Admin's edit of one Traveller. The server's sentence for a wrong field is shown as it comes. */
export function EditTravellerDialog(props: {
  readonly traveller: TravellerJson;
  readonly onClose: () => void;
  readonly onSaved: () => Promise<void>;
}) {
  const t = props.traveller;
  const [name, setName] = useState(t.name);
  const [phone, setPhone] = useState(t.phone);
  const [email, setEmail] = useState(t.email ?? '');
  const [contactName, setContactName] = useState(t.emergencyContactName ?? '');
  const [contactPhone, setContactPhone] = useState(t.emergencyContactPhone ?? '');
  const [relationship, setRelationship] = useState(t.emergencyContactRelationship ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/console/travellers/${t.personId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          phone,
          email,
          emergencyContactName: contactName,
          emergencyContactPhone: contactPhone,
          emergencyContactRelationship: relationship,
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? 'The Traveller was not saved.');
        return;
      }
      notifications.show({ color: 'green', message: 'Traveller saved.' });
      props.onClose();
      await props.onSaved();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal opened onClose={props.onClose} title={`Edit ${t.name}`}>
      <form onSubmit={save}>
        <Stack gap="sm">
          <TextInput label="Name" required maxLength={100} value={name}
            onChange={(e) => setName(e.currentTarget.value)} />
          <TextInput label="Phone" required maxLength={20} type="tel" value={phone}
            onChange={(e) => setPhone(e.currentTarget.value)} />
          <TextInput label="Email" maxLength={200} type="email" value={email}
            onChange={(e) => setEmail(e.currentTarget.value)} />
          <Text size="sm" fw={500} mt="xs">Emergency contact</Text>
          <Text size="xs" c="dimmed">Fill in all three, or leave all three empty.</Text>
          <TextInput label="Contact name" maxLength={100} value={contactName}
            onChange={(e) => setContactName(e.currentTarget.value)} />
          <TextInput label="Contact phone" maxLength={20} type="tel" value={contactPhone}
            onChange={(e) => setContactPhone(e.currentTarget.value)} />
          <TextInput label="Relationship" maxLength={50} value={relationship}
            onChange={(e) => setRelationship(e.currentTarget.value)} />
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="flex-end">
            <Button variant="default" onClick={props.onClose}>Cancel</Button>
            <Button type="submit" loading={busy}>Save</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
