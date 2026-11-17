import type { Metadata } from 'next';

import { Alert, Container } from '@mantine/core';

import { consolePageAccess } from '../page-access';
import { ReportsView } from './ReportsView';

/**
 * The Reports page (`GLOSSARY.md`: Report). Same server-side gate as the Live
 * Board: no session means sign-in, a session without a Console role means a
 * refusal, and nothing about a Traveller is fetched before that is settled.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Reports' };

export default async function ReportsPage() {
  const { access } = await consolePageAccess();

  if (!access.allowed) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Not allowed">
          Reports are for Monitors, Approvers and Admins of their Company. This account (
          {access.reason.replace('_', ' ')}) cannot open them.
        </Alert>
      </Container>
    );
  }

  return <ReportsView />;
}
