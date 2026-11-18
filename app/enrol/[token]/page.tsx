import { Alert, Anchor, Box, Card, Container, Group, Stack, Text } from '@mantine/core';
import type { Metadata } from 'next';
import NextImage from 'next/image';
import Link from 'next/link';

import { ThemeToggle } from '@/components/theme-toggle';
import { systemClock } from '@/server/clock';
import { hashEnrolmentToken } from '@/server/crypto/enrolment-token';
import { webContext } from '@/server/web-context';
import { findEnrolmentByTokenHash } from '@/server/db/repo/enrolment';
import { findCompanyById } from '@/server/db/repo/person';
import { EnrolForm } from './EnrolForm';

/**
 * The page an enrolment link opens: no sign-in, the token in the URL is the
 * credential. A token that never existed, one an Admin cancelled and one an
 * Admin rejected all read the same, so the page does not say which people an
 * Admin invited.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Enrol' };

const SUBMITTED =
  'Thanks. Your details are with your Admin for review. You will get a text and an email once you are approved.';

export default async function EnrolPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const { db } = webContext();
  const row = await findEnrolmentByTokenHash(db, hashEnrolmentToken(token));
  const company = row ? await findCompanyById(db, row.companyId) : undefined;

  let body: React.ReactNode;
  if (!row || !company || row.state === 'cancelled' || row.state === 'rejected') {
    body = <Alert color="red">This link is not valid. Ask your Admin to send a new one.</Alert>;
  } else if (row.state === 'submitted') {
    body = <Alert color="green">{SUBMITTED}</Alert>;
  } else if (row.state === 'approved') {
    body =
      row.role === 'traveller' ? (
        <Alert color="green">{`You are enrolled. Text JOURNEY to ${company.smsNumber} before you drive.`}</Alert>
      ) : (
        <Alert color="green">
          {`You are now ${row.role === 'monitor' ? 'a Monitor' : 'an Approver'} for ${company.name}. `}
          <Anchor component={Link} href="/sign-in">
            Sign in to the Console
          </Anchor>
          {` with ${row.email ?? ''}.`}
        </Alert>
      );
  } else if (row.tokenExpiresAt.getTime() <= systemClock.now().getTime()) {
    body = <Alert color="red">This link has expired. Ask your Admin to send a new one.</Alert>;
  } else {
    body = (
      <EnrolForm
        token={token}
        companyName={company.name}
        phone={row.invitedPhone ?? ''}
        email={row.invitedEmail ?? ''}
        role={row.role}
      />
    );
  }

  return (
    <Container size="xs" py="xl">
      <Stack gap="md">
        <Group justify="flex-end">
          <ThemeToggle />
        </Group>
        <Card withBorder p={{ base: 'md', sm: 'xl' }} radius="md">
          {row && company && row.state === 'invited' ? (
            body
          ) : (
            <Stack align="center" gap="md">
              <NextImage src="/icon.webp" alt="Waycheck" width={64} height={64} loading="eager" />
              {body}
            </Stack>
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
