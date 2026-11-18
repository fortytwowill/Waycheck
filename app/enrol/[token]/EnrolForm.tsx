'use client';

import { Alert, Button, Checkbox, List, Stack, Text, TextInput, Title } from '@mantine/core';
import NextImage from 'next/image';
import { useState, type FormEvent } from 'react';

import type { PersonRole } from '@/server/db/schema';

const SUBMITTED =
  'Thanks. Your details are with your Admin for review. You will get a text and an email once you are approved.';

const TITLE: Readonly<Record<PersonRole, string>> = {
  traveller: 'Enrol with Waycheck',
  monitor: 'Become a Waycheck Monitor',
  approver: 'Become a Waycheck Approver',
};

const CONSENT: Readonly<Record<PersonRole, string>> = {
  traveller: 'I agree to receive texts and calls from Waycheck about my Journeys.',
  monitor: 'I agree to receive texts and calls from Waycheck about Travellers’ Journeys.',
  approver: 'I agree to receive texts from Waycheck asking for my Approval.',
};

const DUTIES: Readonly<Record<'monitor' | 'approver', { title: string; items: readonly string[] }>> = {
  monitor: {
    title: 'What a Monitor does',
    items: [
      'Waycheck alerts you when a Traveller misses a Check-in or does not confirm their Arrival: first by text, then by a phone call.',
      'When you get an alert, call the Traveller straight away. Their emergency contact is on the Journey’s Timeline in the Console.',
      'Once you have reached them, close the Journey or add time on the Live Board, with a short note of what happened.',
      'Keep your phone on and with you. If you do not answer, Waycheck moves on to the next person on the list, so tell your Admin when you cannot cover.',
    ],
  },
  approver: {
    title: 'What an Approver does',
    items: [
      'Waycheck texts you when added time pushes a Journey’s Risk Score above the threshold.',
      'Reply YES to approve or NO to refuse, as soon as you can. You can read the Traveller’s risk evaluation on the Live Board first.',
      'If you do not answer in time, Waycheck asks the next Approver, and refuses the request if nobody answers. The Monitor is told either way.',
    ],
  },
};

/**
 * The Traveller's side of Enrolment: their details, an emergency contact and
 * consent to be texted and called. The server's sentence for any wrong field
 * is shown as it comes (`src/server/domain/enrolment.ts`).
 */
export function EnrolForm(props: {
  readonly token: string;
  readonly companyName: string;
  readonly phone: string;
  readonly email: string;
  readonly role: PersonRole;
}) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState(props.phone);
  const [email, setEmail] = useState(props.email);
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [relationship, setRelationship] = useState('');
  const [consent, setConsent] = useState(false);
  const [duties, setDuties] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/enrol/${encodeURIComponent(props.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          phone,
          email,
          emergencyContactName: contactName,
          emergencyContactPhone: contactPhone,
          emergencyContactRelationship: relationship,
          consent,
          duties,
        }),
      });
      if (response.status === 201) {
        setDone(true);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error ?? 'Your details could not be sent. Try again.');
    } catch {
      setError('Your details could not be sent. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  if (done) return <Alert color="green">{SUBMITTED}</Alert>;

  return (
    <form onSubmit={submit}>
      <Stack gap="sm">
        <Stack align="center" gap="xs" mb="xs">
          <NextImage src="/icon.webp" alt="Waycheck" width={64} height={64} loading="eager" />
          <Title order={1} size="h2" ta="center">
            {TITLE[props.role]}
          </Title>
        </Stack>
        <Text size="sm" c="dimmed">
          {props.role === 'traveller'
            ? `${props.companyName} uses Waycheck to check on you by text while you drive.`
            : `${props.companyName} has invited you to be ${props.role === 'monitor' ? 'a Monitor' : 'an Approver'} on Waycheck.`}
        </Text>

        <TextInput label="Full name" required maxLength={100} value={name} autoComplete="name"
          onChange={(e) => setName(e.currentTarget.value)} />
        <TextInput label="Mobile number" required maxLength={20} type="tel" autoComplete="tel"
          value={phone} onChange={(e) => setPhone(e.currentTarget.value)} />
        <TextInput label="Email" required maxLength={200} type="email" autoComplete="email"
          value={email} onChange={(e) => setEmail(e.currentTarget.value)} />
        {props.role === 'traveller' ? (
          <>
            <Title order={3} size="h4" mt="sm">
              Emergency contact
            </Title>
            <TextInput label="Name" required maxLength={100} value={contactName}
              onChange={(e) => setContactName(e.currentTarget.value)} />
            <TextInput label="Mobile number" required maxLength={20} type="tel" value={contactPhone}
              onChange={(e) => setContactPhone(e.currentTarget.value)} />
            <TextInput label="Relationship" required maxLength={50} placeholder="Spouse, parent, friend…"
              value={relationship} onChange={(e) => setRelationship(e.currentTarget.value)} />
          </>
        ) : (
          <Alert color="yellow" title={DUTIES[props.role].title}>
            <List size="sm" spacing="xs">
              {DUTIES[props.role].items.map((item) => (
                <List.Item key={item}>{item}</List.Item>
              ))}
            </List>
          </Alert>
        )}

        <Checkbox
          mt="sm"
          required
          checked={consent}
          onChange={(e) => setConsent(e.currentTarget.checked)}
          label={CONSENT[props.role]}
        />

        {props.role !== 'traveller' && (
          <Checkbox
            required
            checked={duties}
            onChange={(e) => setDuties(e.currentTarget.checked)}
            label="I have read these responsibilities and I accept them."
          />
        )}

        {error && <Alert color="red">{error}</Alert>}
        <Button type="submit" fullWidth loading={busy}>
          Send for review
        </Button>
      </Stack>
    </form>
  );
}
