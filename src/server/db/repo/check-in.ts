import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { assertCheckInTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import {
  checkIn,
  company,
  journey,
  person,
  type CheckIn,
  type CheckInState,
  type Company,
  type Journey,
  type Person,
} from '../schema';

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
 * The Check-in a Traveller's `OK` answers: the one still `prompted`, or a
 * `flagged` one a late `OK` can still confirm. Ordered by sequence so an `OK`
 * answers the oldest outstanding Check-in rather than an arbitrary row.
 *
 * Two Check-ins are never awaiting an answer at once in the slice, because the
 * reply window is shorter than the interval between them. The order is here so
 * that a shorter window in a later issue degrades predictably.
 */
export async function findAwaitingReply(
  exec: Executor,
  journeyId: string,
): Promise<CheckIn | undefined> {
  const [row] = await exec
    .select()
    .from(checkIn)
    .where(and(eq(checkIn.journeyId, journeyId), inArray(checkIn.state, ['prompted', 'flagged'])))
    .orderBy(asc(checkIn.seq));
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
): Promise<readonly CheckIn[]> {
  if (dueTimes.length === 0) return [];

  return exec
    .insert(checkIn)
    .values(
      dueTimes.map((dueAt, index) => ({
        journeyId,
        seq: index + 1,
        total: dueTimes.length,
        dueAt,
        state: 'scheduled' as const,
        createdAt: now,
        updatedAt: now,
      })),
    )
    .returning();
}

/** Columns a transition may set. `state` is not among them: that is the `to` argument. */
export interface CheckInPatch {
  readonly promptSentAt?: Date;
  readonly repliedAt?: Date;
  readonly flagAlertedAt?: Date;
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

const travellerPerson = alias(person, 'traveller');
const monitorPerson = alias(person, 'monitor');

/**
 * Everyone and everything a Check-in or Arrival message needs: the Journey, its
 * Company (for the time zone the texts are written in), the Traveller the prompt
 * goes to and the Monitor the alert goes to.
 *
 * One query rather than four, because every one of the four timer jobs needs the
 * same shape. It lives here, beside the Check-in queries, only because this
 * agent owns this file: `findById` for a Person and a Company belongs in
 * `repo/person.ts`, and this function should move there once that file is free.
 */
export interface JourneyParties {
  readonly journey: Journey;
  readonly company: Company;
  readonly traveller: Person;
  readonly monitor: Person;
}

export async function findJourneyParties(
  exec: Executor,
  journeyId: string,
): Promise<JourneyParties | undefined> {
  const [row] = await exec
    .select()
    .from(journey)
    .innerJoin(company, eq(company.id, journey.companyId))
    .innerJoin(travellerPerson, eq(travellerPerson.id, journey.travellerId))
    .innerJoin(monitorPerson, eq(monitorPerson.id, journey.monitorId))
    .where(eq(journey.id, journeyId));

  return row;
}
