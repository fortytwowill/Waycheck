'use client';

import { Alert, Button, Card, Container, Stack, TextInput, Title } from '@mantine/core';
import { createAuthClient } from 'better-auth/react';
import { magicLinkClient } from 'better-auth/client/plugins';
import { useState, type FormEvent } from 'react';

/**
 * Magic-link sign-in (`docs/adr/0004`): enter the work email, Waycheck emails a
 * one-use link, the link opens the Console with that identity's roles.
 */

const authClient = createAuthClient({ plugins: [magicLinkClient()] });

export default function SignInPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await authClient.signIn.magicLink({ email });
    setBusy(false);
    if (result.error) {
      setError(result.error.message ?? 'That email could not be used. Try again.');
      return;
    }
    setSent(true);
  };

  return (
    <Container size={380} py="xl">
      <Card withBorder p="lg">
        <Stack gap="md">
          <Title order={2}>Sign in to Waycheck</Title>
          {sent ? (
            <Alert color="green" title="Check your inbox">
              A sign-in link is on its way to {email}. It works once and expires shortly.
            </Alert>
          ) : (
            <form onSubmit={submit}>
              <Stack gap="sm">
                <TextInput
                  label="Work email"
                  placeholder="morgan@example.com"
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.currentTarget.value)}
                  data-autofocus
                />
                {error && <Alert color="red">{error}</Alert>}
                <Button type="submit" loading={busy}>
                  Email me a sign-in link
                </Button>
              </Stack>
            </form>
          )}
        </Stack>
      </Card>
    </Container>
  );
}
