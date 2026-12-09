import { and, desc, eq, sql } from 'drizzle-orm';

import { assertApprovalTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import { approval, type Approval, type ApprovalState, type DenialCause } from '../schema';

/**
 * Queries against `approval`, plus the one function allowed to write
 * `approval.state`. Like `transitionJourney`, it checks the edge table first.
 */

/** The state moved between the read and the write; a late text or timer lost the race. */
export class StaleApprovalError extends Error {
  override readonly name = 'StaleApprovalError';

  constructor(
    readonly approvalId: string,
    readonly expected: ApprovalState,
  ) {
    super(`Approval ${approvalId} is no longer in state ${expected}`);
  }
}

/** What an Approval is about: an Arrival Extension, or the planned departure and arrival times. */
export type ApprovalSubjectInput =
  | { readonly arrivalExtensionId: string }
  | { readonly departureAt: Date; readonly arrivalAt: Date; readonly reasons: string };

export async function insertPendingApproval(
  exec: Executor,
  input: { readonly companyId: string; readonly journeyId: string } & ApprovalSubjectInput,
  now: Date,
): Promise<Approval> {
  assertApprovalTransition(null, 'pending');
  const [row] = await exec
    .insert(approval)
    .values({ ...input, state: 'pending', createdAt: now, updatedAt: now })
    .returning();
  if (!row) throw new Error('insertPendingApproval: the insert returned no row');
  return row;
}

export async function findApprovalById(exec: Executor, id: string): Promise<Approval | undefined> {
  const [row] = await exec.select().from(approval).where(eq(approval.id, id));
  return row;
}

/** The one departure Approval a Journey can ever have (the partial unique index). */
export async function findDepartureApproval(
  exec: Executor,
  journeyId: string,
): Promise<Approval | undefined> {
  const [row] = await exec
    .select()
    .from(approval)
    .where(and(eq(approval.journeyId, journeyId), sql`${approval.arrivalExtensionId} is null`));
  return row;
}

export async function findPendingApprovalForJourney(
  exec: Executor,
  journeyId: string,
): Promise<Approval | undefined> {
  const [row] = await exec
    .select()
    .from(approval)
    .where(and(eq(approval.journeyId, journeyId), eq(approval.state, 'pending')))
    .orderBy(desc(approval.createdAt))
    .limit(1);
  return row;
}

/**
 * Records who is being asked now. Conditional on the position still being what
 * the caller read, so a timeout and an answer cannot both move the ask on.
 * Not a state change, so invariant 4 is untouched.
 */
export async function markAsked(
  exec: Executor,
  current: Approval,
  ask: { readonly personId: string; readonly position: number },
  now: Date,
): Promise<Approval | undefined> {
  const [row] = await exec
    .update(approval)
    .set({ askedPersonId: ask.personId, askedPosition: ask.position, askedAt: now, updatedAt: now })
    .where(
      and(
        eq(approval.id, current.id),
        eq(approval.state, 'pending'),
        sql`${approval.askedPosition} is not distinct from ${current.askedPosition}`,
      ),
    )
    .returning();
  return row;
}

export async function transitionApproval(
  exec: Executor,
  current: Approval,
  to: ApprovalState,
  patch: { readonly decidedByPersonId?: string | null; readonly denialCause?: DenialCause },
  now: Date,
): Promise<Approval> {
  assertApprovalTransition(current.state, to);
  const [row] = await exec
    .update(approval)
    .set({
      state: to,
      decidedByPersonId: patch.decidedByPersonId ?? null,
      denialCause: patch.denialCause ?? null,
      decidedAt: now,
      updatedAt: now,
    })
    .where(and(eq(approval.id, current.id), eq(approval.state, current.state)))
    .returning();
  if (!row) throw new StaleApprovalError(current.id, current.state);
  return row;
}

/**
 * The newest pending Approval of the Company that this person was ever asked
 * about, so a late YES from an Approver asked earlier still counts.
 */
// ponytail: two pending approvals for one Approver resolve to the newest; add a reference code to the text if that becomes common
export async function findPendingApprovalAskedOf(
  exec: Executor,
  companyId: string,
  personId: string,
): Promise<Approval | undefined> {
  const [row] = await exec
    .select()
    .from(approval)
    .where(
      and(
        eq(approval.companyId, companyId),
        eq(approval.state, 'pending'),
        sql`exists (
          select 1 from message_log ml
          where ml.purpose = 'approval_request'
            and ml.person_id = ${personId}
            and ml.dedupe_key like 'approval_request:' || ${approval.id}::text || ':%'
        )`,
      ),
    )
    .orderBy(desc(approval.createdAt))
    .limit(1);
  return row;
}
