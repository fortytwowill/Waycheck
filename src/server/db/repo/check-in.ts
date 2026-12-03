import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

import { assertCheckInTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import { checkIn, type CheckIn, type CheckInState } from '../schema';

/**
 * Queries against `check_in`, plus the one function allowed to write
 * `check_in.state`.
 *
 * Safety invariant 4: every state change goes through `transitionCheckIn`, which
 * checks the edge table before it writes. Nothing else in the codebase sets
 * `check_in.state`.
 */

/**
 * A row changed underneath us: the state moved between the read and the write.
 * Thrown rather than returned, so a Monitor alert can never be sent on the
 * strength of state that no longer holds. A job that sees this rethrows and the
 * retry finds the new state and exits.
 */
export class StaleCheckInError extends Error {
  override readonly name = 'StaleCheckInError';

  constructor(
    readonly checkInId: string,
    readonly expected: CheckInState,
  ) {
    super(`Check-in ${checkInId} is no longer in state ${expected}`);
  }
}

export async function findById(exec: Executor, checkInId: string): Promise<CheckIn | undefined> {
  const [row] = await exec.select().from(checkIn).where(eq(checkIn.id, checkInId));
  return row;
}

/**
 * The Check-in a Traveller's `OK` answers.
 *
 * The `prompted` one wins, because that is the message the Traveller was just
 * sent and is replying to. Without that preference an older `flagged` or
 * `acknowledged` Check-in would take the reply and the fresh prompt would
 * escalate to the Monitor even though the Traveller answered — a false alarm.
 *
 * With nothing prompted, the oldest `flagged` or `acknowledged` one takes the
 * late `OK`, by sequence, so the alert that already went out is resolved by the
 * latest possible answer. Two `prompted` Check-ins cannot exist at once in the
 * slice (the reply window is shorter than the interval), but the order still
 * degrades predictably if that changes.
 */
export async function findAwaitingReply(
  exec: Executor,
  journeyId: string,
): Promise<CheckIn | undefined> {
  const [row] = await exec
    .select()
    .from(checkIn)
    .where(
      and(
        eq(checkIn.journeyId, journeyId),
        inArray(checkIn.state, ['prompted', 'flagged', 'acknowledged']),
      ),
    )
    .orderBy(sql`case when ${checkIn.state} = 'prompted' then 0 else 1 end`, asc(checkIn.seq));
  return row;
}

/**
 * Records the one re-prompt an unclear reply earns (docs/BACKEND.md:152).
 *
 * `reprompted` is not a state, so this is not a transition and invariant 4 is
 * untouched. The update is conditional on the flag still being false, so a
 * second unclear reply claims nothing and the caller stays silent.
 */
export async function markReprompted(
  exec: Executor,
  checkInId: string,
  now: Date,
): Promise<CheckIn | undefined> {
  const [row] = await exec
    .update(checkIn)
    .set({ reprompted: true, updatedAt: now })
    .where(
      and(eq(checkIn.id, checkInId), eq(checkIn.state, 'prompted'), eq(checkIn.reprompted, false)),
    )
    .returning();
  return row;
}

/**
 * Claims the Voice Confirmation for a Check-in still awaiting a reply.
 *
 * Returns `undefined` when the Check-in has been answered, has already been
 * called, or was never prompted. That is how a job running twice places one
 * call (invariant 3). `voice_called_at` is a flag, not a state, so this is not a
 * transition and invariant 4 is untouched.
 */
export async function claimVoiceCall(
  exec: Executor,
  checkInId: string,
  now: Date,
): Promise<CheckIn | undefined> {
  const [row] = await exec
    .update(checkIn)
    .set({ voiceCalledAt: now, updatedAt: now })
    .where(
      and(
        eq(checkIn.id, checkInId),
        eq(checkIn.state, 'prompted'),
        isNull(checkIn.voiceCalledAt),
      ),
    )
    .returning();
  return row;
}

/**
 * Confirms whichever Check-in is awaiting a reply on a Journey.
 *
 * Shared by the two ways a Traveller can answer: an `OK` text and a keypress on
 * the Voice Confirmation (`GLOSSARY.md`: a Check-in is "sent by SMS reply, or by
 * keypress on a Voice Confirmation"). Returns `undefined` when nothing is
 * awaiting, so the caller can say so rather than inventing a confirmation.
 *
 * A late answer on a `flagged` Check-in still confirms and leaves
 * `flag_alerted_at` in place: the alert the Monitor already received is part of
 * the record.
 */
export async function confirmAwaitingCheckIn(
  exec: Executor,
  journeyId: string,
  now: Date,
): Promise<CheckIn | undefined> {
  const awaiting = await findAwaitingReply(exec, journeyId);
  if (!awaiting) {
    return undefined;
  }
  return transitionCheckIn(exec, awaiting, 'confirmed', { repliedAt: now }, now);
}

/**
 * Creates the whole schedule for a Journey in one statement, from the due times
 * `domain/schedule.ts` worked out. `total` is the same on every row so a prompt
 * can read "2 of 3" without a second query.
 *
 * `(journey_id, seq)` is unique, so a second `START` on the same Journey raises
 * a unique violation rather than doubling the Check-ins.
 */
export async function createScheduled(
  exec: Executor,
  journeyId: string,
  dueTimes: readonly Date[],
  now: Date,
  options: { readonly firstSeq: number; readonly total: number } = {
    firstSeq: 1,
    total: dueTimes.length,
  },
): Promise<readonly CheckIn[]> {
  if (dueTimes.length === 0) return [];

  return exec
    .insert(checkIn)
    .values(
      dueTimes.map((dueAt, index) => ({
        journeyId,
        seq: options.firstSeq + index,
        total: options.total,
        dueAt,
        state: 'scheduled' as const,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .returning();
}

/** Every Check-in of a Journey, in sequence. */
export async function findByJourney(exec: Executor, journeyId: string): Promise<readonly CheckIn[]> {
  return exec.select().from(checkIn).where(eq(checkIn.journeyId, journeyId)).orderBy(asc(checkIn.seq));
}

/** Rewrites `total` on every Check-in of a Journey, after an Arrival Extension added more. */
export async function setTotal(
  exec: Executor,
  journeyId: string,
  total: number,
  now: Date,
): Promise<void> {
  await exec.update(checkIn).set({ total, updatedAt: now }).where(eq(checkIn.journeyId, journeyId));
}

/** Columns a transition may set. `state` is not among them: that is the `to` argument. */
export interface CheckInPatch {
  readonly promptSentAt?: Date;
  readonly repliedAt?: Date;
  readonly flagAlertedAt?: Date;
  readonly acknowledgedAt?: Date;
  readonly reprompted?: boolean;
}

/**
 * Moves a Check-in to `to`, applying `patch` in the same statement.
 *
 * The update is conditional on the state we read, which is how the window job
 * and an `OK` arriving at the same moment cannot both act on one Check-in. A
 * late `OK` on a flagged Check-in leaves `flag_alerted_at` alone, because the
 * alert that went to the Monitor is part of the record.
 */
export async function transitionCheckIn(
  exec: Executor,
  current: CheckIn,
  to: CheckInState,
  patch: CheckInPatch,
  now: Date,
): Promise<CheckIn> {
  assertCheckInTransition(current.state, to);

  const [row] = await exec
    .update(checkIn)
    .set({ ...patch, state: to, updatedAt: now })
    .where(and(eq(checkIn.id, current.id), eq(checkIn.state, current.state)))
    .returning();

  if (!row) throw new StaleCheckInError(current.id, current.state);
  return row;
}
