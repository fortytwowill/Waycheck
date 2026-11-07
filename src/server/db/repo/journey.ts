import { and, eq, inArray } from 'drizzle-orm';

import { assertJourneyTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import { journey, type CloseReason, type DeclarationStep, type Journey, type JourneyState } from '../schema';

/**
 * Queries against `journey`, plus the one function allowed to write
 * `journey.state`.
 *
 * Safety invariant 4: every state change goes through `transitionJourney`, which
 * checks the edge table before it writes. Nothing else in the codebase sets
 * `journey.state`.
 */

/** The states that count as live. Matches the `journey_one_active_per_traveller` index. */
export const ACTIVE_STATES: readonly JourneyState[] = ['declaring', 'ready', 'underway'];

/**
 * A row changed underneath us: the state moved between the read and the write.
 * Thrown rather than returned, so an inbound text can never be answered on the
 * strength of state that no longer holds.
 */
export class StaleJourneyError extends Error {
  override readonly name = 'StaleJourneyError';

  constructor(
    readonly journeyId: string,
    readonly expected: JourneyState,
  ) {
    super(`Journey ${journeyId} is no longer in state ${expected}`);
  }
}

export async function findById(exec: Executor, journeyId: string): Promise<Journey | undefined> {
  const [row] = await exec.select().from(journey).where(eq(journey.id, journeyId));
  return row;
}

/**
 * The Traveller's live Journey, if any. The partial unique index guarantees
 * there is at most one, so a second `JOURNEY` text has something to refuse.
 */
export async function findActiveByTraveller(
  exec: Executor,
  travellerId: string,
): Promise<Journey | undefined> {
  const [row] = await exec
    .select()
    .from(journey)
    .where(and(eq(journey.travellerId, travellerId), inArray(journey.state, [...ACTIVE_STATES])));
  return row;
}

export interface CreateDeclaringInput {
  readonly companyId: string;
  readonly travellerId: string;
  readonly monitorId: string;
}

/**
 * Opens a declaration at the first question. The `none -> declaring` edge, so it
 * is checked against the same table as every other transition.
 *
 * A second active Journey for the Traveller raises a unique violation from
 * `journey_one_active_per_traveller`. The caller checks first; the index is what
 * makes the check safe under two texts arriving at once.
 */
export async function createDeclaring(
  exec: Executor,
  input: CreateDeclaringInput,
  now: Date,
): Promise<Journey> {
  assertJourneyTransition(null, 'declaring');

  const [row] = await exec
    .insert(journey)
    .values({
      companyId: input.companyId,
      travellerId: input.travellerId,
      monitorId: input.monitorId,
      state: 'declaring',
      declarationStep: 'start_point',
      badInputCount: 0,
      lastInboundAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  if (!row) throw new Error('createDeclaring: the insert returned no row');
  return row;
}

/** Columns a transition may set. `state` is not among them: that is the `to` argument. */
export interface JourneyPatch {
  readonly declarationStep?: DeclarationStep | null | undefined;
  readonly badInputCount?: number | undefined;
  readonly startPoint?: string | undefined;
  readonly destination?: string | undefined;
  readonly plannedDeparture?: Date | undefined;
  readonly expectedArrival?: Date | undefined;
  readonly handsFree?: boolean | undefined;
  readonly startedAt?: Date | undefined;
  readonly arrivalPromptSentAt?: Date | undefined;
  readonly arrivalAlertSentAt?: Date | undefined;
  readonly arrivedAt?: Date | undefined;
  readonly closeReason?: CloseReason | undefined;
  readonly lastInboundAt?: Date | undefined;
}

/**
 * Moves a Journey to `to`, applying `patch` in the same statement.
 *
 * The update is conditional on the state we read, which is how two workers, or
 * a job and an inbound text, cannot both act on the same Journey. `declaring` is
 * the only state that carries a declaration step, and that is enforced here
 * rather than left to each caller, because the database's check constraint
 * refuses the row either way and a forgotten null would read as a bug elsewhere.
 */
export async function transitionJourney(
  exec: Executor,
  current: Journey,
  to: JourneyState,
  patch: JourneyPatch,
  now: Date,
): Promise<Journey> {
  assertJourneyTransition(current.state, to);

  const declarationStep =
    to === 'declaring' ? (patch.declarationStep ?? current.declarationStep) : null;

  const [row] = await exec
    .update(journey)
    .set({ ...patch, state: to, declarationStep, updatedAt: now })
    .where(and(eq(journey.id, current.id), eq(journey.state, current.state)))
    .returning();

  if (!row) throw new StaleJourneyError(current.id, current.state);
  return row;
}
