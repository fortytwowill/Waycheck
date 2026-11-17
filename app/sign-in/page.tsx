'use client';

import {
  Alert,
  Box,
  Button,
  Card,
  Container,
  Group,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { createAuthClient } from 'better-auth/react';
import { magicLinkClient } from 'better-auth/client/plugins';
import NextImage from 'next/image';
import { useState, type FormEvent } from 'react';

import { ThemeToggle } from '@/components/theme-toggle';

/**
 * Magic-link sign-in (`docs/adr/0004`): enter the work email, Waycheck emails
 * a one-use link, and the link opens the Console with that identity's roles.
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
    const result = await authClient.signIn.magicLink({ email, callbackURL: '/console/live-board' });
    setBusy(false);
    if (result.error) {
      setError(result.error.message ?? 'That email could not be used. Try again.');
      return;
    }
    setSent(true);
  };

  return (
    <Container size={380} py="xl">
      <Stack gap="md">
        <Group justify="flex-end">
          <ThemeToggle />
        </Group>

        <Card withBorder p={{ base: 'md', sm: 'xl' }} radius="md">
          <Stack align="center" gap="xs" mb="md">
            <NextImage src="/icon.webp" alt="Waycheck" width={64} height={64} loading="eager" />
            <Title order={1} size="h2" ta="center">
              Sign in to Waycheck
            </Title>
          </Stack>

          {sent ? (
            <Alert color="green" title="Check your inbox">
              A sign-in link is on its way to {email}. It works once and expires
              shortly.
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
                {error && (
                  <Alert color="red" title="Sign-in problem">
                    {error}
                  </Alert>
                )}
                <Button type="submit" fullWidth loading={busy}>
                  Email me a sign-in link
                </Button>
              </Stack>
            </form>
          )}
        </Card>

        <Box ta="center">
          <Text size="xs" c="dimmed">
            Journey management by SMS for people who travel by road.
          </Text>
        </Box>
      </Stack>
    </Container>
  );
}
