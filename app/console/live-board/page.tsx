import type { Metadata } from 'next';

import { Alert, Container } from '@mantine/core';

import { canActOnJourneys, isAdmin } from '@/server/console/access';
import { findCompanyById } from '@/server/db/repo/person';
import { consolePageAccess } from '../page-access';
import { LiveBoardView } from './LiveBoardView';

/**
 * The Live Board page (`SPEC.md` Reliability 7). The role gate runs server-side
 * before anything renders: no session means sign-in, a session without a
 * Monitor or Admin role means a refusal — the page never fetches board data it
 * is not allowed to show.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Live Board' };

export default async function LiveBoardPage() {
  const { db, access } = await consolePageAccess();

  if (!access.allowed) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Not allowed">
          The Live Board is for Monitors, Approvers and Admins of their Company. This
          account ({access.reason.replace('_', ' ')}) cannot open it.
        </Alert>
      </Container>
    );
  }

  const company = await findCompanyById(db, access.companyId);
  if (!company) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Not allowed">
          The Company for this account could not be found.
        </Alert>
      </Container>
    );
  }

  return (
    <LiveBoardView
      canManage={isAdmin(access.role)}
      canAct={canActOnJourneys(access.role)}
      timeZone={company.timeZone}
    />
  );
}
