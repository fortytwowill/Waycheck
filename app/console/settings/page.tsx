import { Alert, Container } from '@mantine/core';
import type { Metadata } from 'next';

import { isAdmin } from '@/server/console/access';
import { consolePageAccess } from '../page-access';
import { SettingsView } from './SettingsView';

/**
 * The Settings page (`docs/adr/0001` + `SPEC.md` Company configuration). The
 * role gate runs server-side: Monitors are refused before anything renders,
 * Admins get the page.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Settings' };

export default async function SettingsPage() {
  const { access } = await consolePageAccess();

  if (!access.allowed || !isAdmin(access.role)) {
    return (
      <Container size="sm" py="xl">
        <Alert color="red" title="Admins only">
          Settings hold this Company&apos;s credentials and contacts. Ask an
          Admin for access.
        </Alert>
      </Container>
    );
  }

  return <SettingsView />;
}
