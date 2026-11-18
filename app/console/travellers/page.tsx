import { Alert, Container } from '@mantine/core';
import type { Metadata } from 'next';

import { isAdmin } from '@/server/console/access';
import { consolePageAccess } from '../page-access';
import { TravellersView } from './TravellersView';

/**
 * The Travellers page (`GLOSSARY.md` Enrolment). The role gate runs server-side,
 * the same as the Live Board: Monitors, Approvers and Admins get the page. Only
 * Admins can invite, review, edit or remove; everyone else sees a read-only list.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Travellers' };

export default async function TravellersPage() {
  const { access } = await consolePageAccess();

  if (!access.allowed) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Not allowed">
          The Travellers page is for Monitors, Approvers and Admins of their Company.
        </Alert>
      </Container>
    );
  }

  return <TravellersView manage={isAdmin(access.role)} />;
}
