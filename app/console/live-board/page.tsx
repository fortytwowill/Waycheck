import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import type { Metadata } from 'next';

import { Alert, Container } from '@mantine/core';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { resolveBoardAccess, sessionTokenFromCookieHeader } from '@/server/console/access';
import { getDb } from '@/server/db/client';
import { LiveBoardView } from './LiveBoardView';

/**
 * The Live Board page (`SPEC.md` Reliability 7). The role gate runs server-side
 * before anything renders: no session means sign-in, a session without a
 * Monitor or Admin role means a refusal — the page never fetches board data it
 * is not allowed to show.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Live Board · Waycheck' };

export default async function LiveBoardPage() {
  const { db } = getDb(getConfig().databaseUrl);
  // The same parser the API route uses, so page and API can never disagree
  // about what counts as a session.
  const header = await headers();
  const token = sessionTokenFromCookieHeader(header.get('cookie'));
  const access = await resolveBoardAccess(db, token, systemClock.now());

  if (!access.allowed) {
    if (access.reason === 'no_session' || access.reason === 'expired') {
      redirect('/sign-in');
    }
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Not allowed">
          The Live Board is for Monitors and Admins of their Company. This
          account ({access.reason.replace('_', ' ')}) cannot open it.
        </Alert>
      </Container>
    );
  }

  return <LiveBoardView canManage={access.role === 'owner' || access.role === 'admin'} />;
}
