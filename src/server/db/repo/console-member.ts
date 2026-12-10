import { randomUUID } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';

import type { Executor } from '../client';
import { authMember, authUser, type FallbackLadder } from '../schema';

/** Queries against `auth_user` and `auth_member` for Console memberships. No business rules. */

/** Better Auth looks users up by lower-case email, so every address written here is lower-cased. */
const emailIs = (email: string) => sql`lower(${authUser.email}) = ${email.toLowerCase()}`;

/** The Console membership this email already holds in the Company, whatever its role. */
export async function findMembershipByEmail(
  exec: Executor,
  companyId: string,
  email: string,
): Promise<{ readonly userId: string; readonly role: string } | undefined> {
  const [row] = await exec
    .select({ userId: authMember.userId, role: authMember.role })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(and(eq(authMember.organizationId, companyId), emailIs(email)))
    .limit(1);
  return row;
}

/**
 * Gives a Monitor or Approver a Console login: the user row if the address is
 * new, and a membership in the Company. An existing membership, an Admin's
 * included, is left as it is.
 */
export async function grantConsoleAccess(
  exec: Executor,
  input: {
    readonly companyId: string;
    readonly email: string;
    readonly name: string;
    readonly role: FallbackLadder;
  },
  now: Date,
): Promise<void> {
  const email = input.email.toLowerCase();
  await exec
    .insert(authUser)
    .values({ id: randomUUID(), name: input.name, email, emailVerified: false, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: authUser.email });
  const [user] = await exec.select({ id: authUser.id }).from(authUser).where(emailIs(email));
  if (!user) throw new Error('grantConsoleAccess: no user row after insert');
  await exec
    .insert(authMember)
    .values({ id: randomUUID(), organizationId: input.companyId, userId: user.id, role: input.role, createdAt: now })
    .onConflictDoNothing({ target: [authMember.organizationId, authMember.userId] });
}

/**
 * Takes a Monitor's or Approver's Console login away. The `role` filter means
 * an Admin's membership can never be deleted here. Sessions are left alone:
 * `resolveBoardAccess` re-reads membership on every request.
 */
export async function revokeConsoleAccess(
  exec: Executor,
  companyId: string,
  email: string,
  role: FallbackLadder,
): Promise<void> {
  await exec.delete(authMember).where(
    and(
      eq(authMember.organizationId, companyId),
      eq(authMember.role, role),
      inArray(authMember.userId, exec.select({ id: authUser.id }).from(authUser).where(emailIs(email))),
    ),
  );
}

/**
 * Lower-cased, de-duplicated, sorted emails of the Admins: one Company's, or
 * every Company's when `companyId` is null.
 */
export async function listAdminEmails(
  exec: Executor,
  companyId: string | null,
): Promise<readonly string[]> {
  const rows = await exec
    .select({ email: sql<string>`lower(${authUser.email})` })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(
      and(
        eq(authMember.role, 'admin'),
        companyId === null ? undefined : eq(authMember.organizationId, companyId),
      ),
    );
  return [...new Set(rows.map((row) => row.email))].sort();
}
