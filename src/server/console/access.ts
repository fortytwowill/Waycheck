import { eq } from 'drizzle-orm';

import type { Executor } from '../db/client';
import { authMember, authSession } from '../db/schema';

/**
 * The Console's role gate (`SPEC.md` UI): the Live Board is for Monitors and
 * Admins. A session token is the cookie Better Auth sets on sign-in; this is a
 * pure database lookup so the gate is testable without the auth runtime.
 *
 * A user may hold memberships in several Companies later; today a member's
 * first organization is the one they are served from.
 */

export type BoardAccess =
  | {
      readonly allowed: true;
      readonly companyId: string;
      readonly userId: string;
      readonly role: string;
    }
  | {
      readonly allowed: false;
      readonly reason: 'no_session' | 'expired' | 'no_organization' | 'forbidden';
    };

/** Roles that may open the Live Board. `owner` is an Admin by definition. */
const BOARD_ROLES: Record<string, true> = { owner: true, admin: true, monitor: true };

/** Reads Better Auth's session cookie out of a request's Cookie header. */
export function sessionTokenFromCookieHeader(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'better-auth.session_token') {
      // The cookie carries `<token>.<hmac-signature>`, URL-encoded. The
      // database stores the bare token, so decode and strip the signature.
      try {
        return decodeURIComponent(rest.join('=')).split('.')[0];
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function resolveBoardAccess(
  exec: Executor,
  sessionToken: string | undefined,
  now: Date,
): Promise<BoardAccess> {
  if (!sessionToken) {
    return { allowed: false, reason: 'no_session' };
  }

  const rows = await exec
    .select({ userId: authSession.userId, expiresAt: authSession.expiresAt })
    .from(authSession)
    .where(eq(authSession.token, sessionToken))
    .limit(1);
  const session = rows[0];
  if (!session) {
    return { allowed: false, reason: 'no_session' };
  }
  if (session.expiresAt.getTime() <= now.getTime()) {
    return { allowed: false, reason: 'expired' };
  }

  const memberships = await exec
    .select({ organizationId: authMember.organizationId, role: authMember.role })
    .from(authMember)
    .where(eq(authMember.userId, session.userId))
    .limit(1);
  const membership = memberships[0];
  if (!membership) {
    return { allowed: false, reason: 'no_organization' };
  }
  if (!BOARD_ROLES[membership.role]) {
    return { allowed: false, reason: 'forbidden' };
  }

  return {
    allowed: true,
    companyId: membership.organizationId,
    userId: session.userId,
    role: membership.role,
  };
}

/** Roles that may manage Company configuration: credentials and contacts. */
const ADMIN_ROLES: Record<string, true> = { owner: true, admin: true };

export type SettingsAccess =
  | { readonly allowed: true; readonly companyId: string; readonly userId: string }
  | {
      readonly allowed: false;
      readonly reason: 'no_session' | 'expired' | 'no_organization' | 'forbidden';
    };

/**
 * The Settings gate: stricter than the board — configuration (credentials,
 * contacts, fallbacks) is an Admin-and-owner surface. Monitors are refused.
 */
export async function resolveSettingsAccess(
  exec: Executor,
  sessionToken: string | undefined,
  now: Date,
): Promise<SettingsAccess> {
  const board = await resolveBoardAccess(exec, sessionToken, now);
  if (!board.allowed) return board;
  if (!ADMIN_ROLES[board.role]) return { allowed: false, reason: 'forbidden' };
  return { allowed: true, companyId: board.companyId, userId: board.userId };
}
