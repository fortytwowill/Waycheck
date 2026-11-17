import { eq } from 'drizzle-orm';

import type { Executor } from '../db/client';
import { authMember, authSession, authUser } from '../db/schema';

/**
 * The Console's role gate (`SPEC.md` UI): the Live Board is for Monitors,
 * Approvers and Admins. A session token is the cookie Better Auth sets on sign-in; this is a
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

/**
 * What each Console role may do, and the one place it is written down. A role
 * missing from this table may open nothing. Approvers read the board to reach a
 * Traveller's risk evaluation but do not act on a Journey.
 */
const ROLE_POWERS: Readonly<Record<string, { readonly act: boolean; readonly manage: boolean }>> = {
  admin: { act: true, manage: true },
  monitor: { act: true, manage: false },
  approver: { act: false, manage: false },
};

/** Roles that may close a Journey or add time to it. */
export function canActOnJourneys(role: string): boolean {
  return ROLE_POWERS[role]?.act === true;
}

/** The one role that manages a Company: Settings, Travellers, invitations and the contact lists. */
export function isAdmin(role: string): boolean {
  return ROLE_POWERS[role]?.manage === true;
}

/** A refusal that means "sign in" rather than "this is not for you". */
export function needsSignIn(access: Extract<BoardAccess, { allowed: false }>): boolean {
  return access.reason === 'no_session' || access.reason === 'expired';
}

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

/** The session a token names, live or not; `undefined` when the token names none. */
export async function findSession(
  exec: Executor,
  sessionToken: string,
): Promise<{ readonly userId: string; readonly expiresAt: Date } | undefined> {
  const [session] = await exec
    .select({ userId: authSession.userId, expiresAt: authSession.expiresAt })
    .from(authSession)
    .where(eq(authSession.token, sessionToken))
    .limit(1);
  return session;
}

export async function resolveBoardAccess(
  exec: Executor,
  sessionToken: string | undefined,
  now: Date,
): Promise<BoardAccess> {
  const session = sessionToken ? await findSession(exec, sessionToken) : undefined;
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
  if (!Object.hasOwn(ROLE_POWERS, membership.role)) {
    return { allowed: false, reason: 'forbidden' };
  }

  return {
    allowed: true,
    companyId: membership.organizationId,
    userId: session.userId,
    role: membership.role,
  };
}

/** The name a signed-in user goes by in texts and Reports: their name, or their email. */
export async function findConsoleUserName(exec: Executor, userId: string): Promise<string> {
  const [user] = await exec
    .select({ name: authUser.name, email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, userId));
  if (!user) throw new Error(`Console user ${userId} does not exist`);
  return user.name.trim() || user.email;
}

/**
 * Whether this signed-in user is the platform operator: the one person whose
 * email is `OPERATOR_EMAIL`. Settings that belong to the whole platform, not one
 * Company, are theirs alone. False when the address is unset.
 */
export async function isPlatformOperator(
  exec: Executor,
  userId: string,
  operatorEmail: string | undefined,
): Promise<boolean> {
  const operator = operatorEmail?.trim().toLowerCase();
  if (!operator) return false;
  const [user] = await exec
    .select({ email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, userId));
  return user?.email.trim().toLowerCase() === operator;
}
