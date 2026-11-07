import { Alert, Container } from '@mantine/core';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import type { Metadata } from 'next';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import {
  resolveBoardAccess,
  sessionTokenFromCookieHeader,
} from '@/server/console/access';
import { getDb } from '@/server/db/client';
import { SettingsView } from './SettingsView';

/**
 * The Settings page (`docs/adr/0001` + `SPEC.md` Company configuration). The
 * role gate runs server-side: Monitors are refused before anything renders,
 * owners and admins get the page. The session cookie is parsed with the same
 * helper the board API uses, so page and API can never disagree about what a
 * session is.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Settings · Waycheck' };

export default async function SettingsPage() {
  const { db } = getDb(getConfig().databaseUrl);
  const headerList = await headers();
  const token = sessionTokenFromCookieHeader(headerList.get('cookie'));
  const access = await resolveBoardAccess(db, token, systemClock.now());

  if (!access.allowed) {
    redirect('/sign-in');
  }

  const isAdmin = access.role === 'owner' || access.role === 'admin';
  if (!isAdmin) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Admins and owners only">
          Settings hold this Company&apos;s credentials and contacts. Ask an
          admin for access.
        </Alert>
      </Container>
    );
  }

  return <SettingsView />;
}
