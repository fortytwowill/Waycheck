import { and, desc, eq, inArray, or } from 'drizzle-orm';

import { assertEnrolmentTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import { authUser, enrolment, type Enrolment, type EnrolmentState, type PersonRole } from '../schema';

/**
 * Queries against `enrolment`, plus the one function allowed to write
 * `enrolment.state`. Like `transitionApproval`, it checks the edge
 * table first.
 */

/** The state moved between the read and the write; another Admin or a second submit won the race. */
export class StaleEnrolmentError extends Error {
  override readonly name = 'StaleEnrolmentError';

  constructor(
    readonly enrolmentId: string,
    readonly expected: EnrolmentState,
  ) {
    super(`Enrolment ${enrolmentId} is no longer in state ${expected}`);
  }
}

const OPEN: readonly EnrolmentState[] = ['invited', 'submitted'];

export async function insertEnrolment(
  exec: Executor,
  input: {
    readonly companyId: string;
    readonly invitedPhone: string | null;
    readonly invitedEmail: string | null;
    readonly tokenHash: string;
    readonly tokenExpiresAt: Date;
    readonly invitedByUserId: string;
    readonly role: PersonRole;
  },
  now: Date,
): Promise<Enrolment> {
  assertEnrolmentTransition(null, 'invited');
  const [row] = await exec
    .insert(enrolment)
    .values({ ...input, state: 'invited', linkSentAt: now, createdAt: now, updatedAt: now })
    .returning();
  if (!row) throw new Error('insertEnrolment: the insert returned no row');
  return row;
}

export async function findEnrolmentByTokenHash(
  exec: Executor,
  tokenHash: string,
): Promise<Enrolment | undefined> {
  const [row] = await exec.select().from(enrolment).where(eq(enrolment.tokenHash, tokenHash));
  return row;
}

/** One enrolment by id, scoped to the Company so an Admin cannot reach another Company's. */
export async function findEnrolmentById(
  exec: Executor,
  companyId: string,
  id: string,
): Promise<Enrolment | undefined> {
  const [row] = await exec
    .select()
    .from(enrolment)
    .where(and(eq(enrolment.id, id), eq(enrolment.companyId, companyId)));
  return row;
}

/** Invited or submitted rows that share the phone or the email. At most two can exist (one per index). */
export async function findOpenEnrolments(
  exec: Executor,
  companyId: string,
  who: { readonly phone: string | null; readonly email: string | null },
): Promise<readonly Enrolment[]> {
  const matches = [
    who.phone === null ? undefined : eq(enrolment.invitedPhone, who.phone),
    who.email === null ? undefined : eq(enrolment.invitedEmail, who.email),
  ].filter((m) => m !== undefined);
  if (matches.length === 0) return [];
  return exec
    .select()
    .from(enrolment)
    .where(
      and(
        eq(enrolment.companyId, companyId),
        inArray(enrolment.state, OPEN),
        or(...matches),
      ),
    );
}

/** Issues a fresh link on an unanswered invitation. Not a state change. */
export async function rotateEnrolmentToken(
  exec: Executor,
  current: Enrolment,
  next: { readonly tokenHash: string; readonly tokenExpiresAt: Date; readonly invitedByUserId: string },
  now: Date,
): Promise<Enrolment | undefined> {
  const [row] = await exec
    .update(enrolment)
    .set({ ...next, linkSentAt: now, updatedAt: now })
    .where(and(eq(enrolment.id, current.id), eq(enrolment.state, 'invited')))
    .returning();
  return row;
}

export type EnrolmentPatch = Partial<
  Pick<
    Enrolment,
    | 'name'
    | 'phone'
    | 'email'
    | 'emergencyContactName'
    | 'emergencyContactPhone'
    | 'emergencyContactRelationship'
    | 'consentedAt'
    | 'dutiesAcceptedAt'
    | 'submittedAt'
    | 'decidedByUserId'
    | 'decidedAt'
    | 'personId'
  >
>;

export async function transitionEnrolment(
  exec: Executor,
  current: Enrolment,
  to: EnrolmentState,
  patch: EnrolmentPatch,
  now: Date,
): Promise<Enrolment> {
  assertEnrolmentTransition(current.state, to);
  const [row] = await exec
    .update(enrolment)
    .set({ ...patch, state: to, updatedAt: now })
    .where(and(eq(enrolment.id, current.id), eq(enrolment.state, current.state)))
    .returning();
  if (!row) throw new StaleEnrolmentError(current.id, current.state);
  return row;
}

export async function listEnrolments(
  exec: Executor,
  companyId: string,
  states: readonly EnrolmentState[],
): Promise<readonly Enrolment[]> {
  return exec
    .select()
    .from(enrolment)
    .where(and(eq(enrolment.companyId, companyId), inArray(enrolment.state, states)))
    .orderBy(desc(enrolment.createdAt));
}

/** The email of the Admin who sent the invitation, or undefined when that user is gone. */
export async function findInviterEmail(exec: Executor, row: Enrolment): Promise<string | undefined> {
  const [inviter] = await exec
    .select({ email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, row.invitedByUserId));
  return inviter?.email;
}
