'use client';

import { ActionIcon, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconLogout } from '@tabler/icons-react';
import { createAuthClient } from 'better-auth/react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

/**
 * Ends the Console session. Better Auth deletes the session row and clears the
 * cookie, so the old cookie stops working at once, not when it would expire.
 *
 * `useSignOut` is the action. The Console header uses it twice: for the icon
 * button below, in its wide-screen row, and for the "Sign out" entry of its
 * phone menu.
 */

const authClient = createAuthClient();

export function useSignOut(): { readonly busy: boolean; readonly signOut: () => Promise<void> } {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const signOut = async () => {
    setBusy(true);
    const result = await authClient.signOut();
    if (result.error) {
      notifications.show({ color: 'red', message: 'Could not sign out. Try again.' });
      setBusy(false);
      return;
    }
    router.replace('/sign-in');
  };

  return { busy, signOut };
}

/** Icon only, sized like the theme toggle's buttons, which sit beside it. */
export function SignOutButton() {
  const { busy, signOut } = useSignOut();

  return (
    <Tooltip label="Sign out" position="bottom">
      <ActionIcon
        variant="default"
        size={26}
        aria-label="Sign out"
        loading={busy}
        onClick={() => void signOut()}
      >
        <IconLogout size={14} />
      </ActionIcon>
    </Tooltip>
  );
}
