import { and, eq, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { assertJourneyTransition } from '../../domain/transitions';
import type { Executor } from '../client';
import type { RouteOffer } from '../../domain/route';
import {
  company,
  journey,
  person,
  type CloseReason,
  type Company,
  type DeclarationStep,
  type Journey,
  type JourneyState,
  type NightTravelAnswer,
  type Person,
  type PhoneCoverage,
  type RoadCondition,
  type WeatherCondition,
} from '../schema';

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
  readonly routeChoice?: number | undefined;
  readonly handsFree?: boolean | undefined;
  readonly declaredWeather?: WeatherCondition | undefined;
  readonly declaredWeatherNote?: string | undefined;
  readonly declaredRoad?: RoadCondition | undefined;
  readonly declaredRoadNote?: string | undefined;
  readonly nightTravel?: NightTravelAnswer | undefined;
  readonly phoneCoverage?: PhoneCoverage | undefined;
  readonly riskScore?: number | undefined;
  readonly startedAt?: Date | undefined;
  readonly arrivalPromptSentAt?: Date | undefined;
  readonly arrivalAlertSentAt?: Date | undefined;
  readonly arrivedAt?: Date | undefined;
  readonly closeReason?: CloseReason | undefined;
  readonly closedByUserId?: string | undefined;
  readonly closeNote?: string | undefined;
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

/**
 * Stores the Routes offered to a Journey waiting on its Route choice. Conditional
 * on exactly that still being true, so a second offer cannot overwrite the first:
 * returns undefined when the Journey moved on or already has a list.
 */
export async function saveRouteOffer(
  exec: Executor,
  journeyId: string,
  offer: RouteOffer,
  now: Date,
): Promise<Journey | undefined> {
  const [row] = await exec
    .update(journey)
    .set({ routeOffer: offer, updatedAt: now })
    .where(
      and(
        eq(journey.id, journeyId),
        eq(journey.state, 'declaring'),
        eq(journey.declarationStep, 'route'),
        isNull(journey.routeOffer),
      ),
    )
    .returning();
  return row;
}

/**
 * Applies an Arrival Extension to an underway Journey: the new due time, the
 * re-scored risk, and a clean slate for the arrival prompt and alert so the new
 * round asks again. Conditional on `extension_count` still being what the caller
 * read, so two extensions at once cannot both win; returns `undefined` when the
 * Journey moved on. It writes no state column, so invariant 4 is untouched.
 */
export async function applyArrivalExtension(
  exec: Executor,
  current: Journey,
  patch: { readonly arrivalExtendedTo: Date; readonly riskScore: number | null },
  now: Date,
): Promise<Journey | undefined> {
  const [row] = await exec
    .update(journey)
    .set({
      arrivalExtendedTo: patch.arrivalExtendedTo,
      extensionCount: current.extensionCount + 1,
      riskScore: patch.riskScore,
      arrivalPromptSentAt: null,
      arrivalAlertSentAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(journey.id, current.id),
        eq(journey.state, 'underway'),
        eq(journey.extensionCount, current.extensionCount),
      ),
    )
    .returning();
  return row;
}

/** The two once-per-round marks on a Journey: the arrival question and the not-arrived alert. */
const ARRIVAL_MARK_COLUMN = {
  prompt: 'arrivalPromptSentAt',
  alert: 'arrivalAlertSentAt',
} as const;

/**
 * Takes the one arrival prompt, or the one not-arrived alert, a Journey gets in
 * its current round. Returns `undefined` when the Journey has moved on, the
 * round changed (`extensionCount`) or another run already has it, which is how a
 * job running twice acts once (invariant 3). The mark is a flag, not a state, so
 * invariant 4 is untouched.
 */
export async function claimArrivalMark(
  exec: Executor,
  journeyId: string,
  mark: keyof typeof ARRIVAL_MARK_COLUMN,
  extensionCount: number,
  now: Date,
): Promise<Journey | undefined> {
  const column = ARRIVAL_MARK_COLUMN[mark];
  const [row] = await exec
    .update(journey)
    .set({ [column]: now, updatedAt: now })
    .where(
      and(
        eq(journey.id, journeyId),
        eq(journey.state, 'underway'),
        isNull(journey[column]),
        eq(journey.extensionCount, extensionCount),
      ),
    )
    .returning();
  return row;
}

const travellerPerson = alias(person, 'traveller');
const monitorPerson = alias(person, 'monitor');

/**
 * Everyone and everything a timer job or an approval needs about a Journey: the
 * Journey, its Company (for the time zone the texts are written in), the
 * Traveller the prompt goes to and the Monitor the alert goes to. One query
 * rather than four, because every one of those callers needs the same shape.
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
