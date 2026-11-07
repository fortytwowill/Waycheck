import type { CheckInState, JourneyState } from '../db/schema';

/**
 * The only place a Journey or Check-in state change is judged. Safety invariant
 * 4: all state changes go through here, and an edge not in the tables below is
 * refused rather than written.
 *
 * The tables are docs/BACKEND.md:124 and :140, copied edge for edge. They are
 * pure: the row update and the message_log row that announces it are the
 * caller's transaction. That split is deliberate, because a guard that also
 * wrote would have to be mocked in order to test the guard.
 */

/** "No Journey row yet" is a real from-state: it is how a declaration starts. */
export type JourneyFrom = JourneyState | null;

export type TransitionEntity = 'journey' | 'check_in';

export class InvalidTransitionError extends Error {
  override readonly name = 'InvalidTransitionError';

  constructor(
    readonly entity: TransitionEntity,
    readonly from: string | null,
    readonly to: string,
  ) {
    super(`${entity} cannot move from ${from ?? 'none'} to ${to}`);
  }
}

export const JOURNEY_EDGES: ReadonlyMap<JourneyFrom, ReadonlySet<JourneyState>> = new Map([
  [null, new Set<JourneyState>(['declaring'])],
  // declaring to declaring is the ordinary case: one answer, valid or not,
  // advances the step or burns a strike without leaving the state.
  ['declaring', new Set<JourneyState>(['declaring', 'ready', 'cancelled', 'expired'])],
  ['ready', new Set<JourneyState>(['underway', 'cancelled', 'expired'])],
  ['underway', new Set<JourneyState>(['arrived'])],
] satisfies readonly (readonly [JourneyFrom, ReadonlySet<JourneyState>])[]);

export const CHECK_IN_EDGES: ReadonlyMap<CheckInState, ReadonlySet<CheckInState>> = new Map([
  ['scheduled', new Set<CheckInState>(['prompted'])],
  ['prompted', new Set<CheckInState>(['confirmed', 'flagged'])],
  // A late OK still confirms. flag_alerted_at stays set, so the Monitor alert
  // that already went out remains on the record.
  ['flagged', new Set<CheckInState>(['confirmed'])],
] satisfies readonly (readonly [CheckInState, ReadonlySet<CheckInState>])[]);

export function canJourneyTransition(from: JourneyFrom, to: JourneyState): boolean {
  return JOURNEY_EDGES.get(from)?.has(to) ?? false;
}

export function canCheckInTransition(from: CheckInState, to: CheckInState): boolean {
  return CHECK_IN_EDGES.get(from)?.has(to) ?? false;
}

export function assertJourneyTransition(from: JourneyFrom, to: JourneyState): void {
  if (!canJourneyTransition(from, to)) throw new InvalidTransitionError('journey', from, to);
}

export function assertCheckInTransition(from: CheckInState, to: CheckInState): void {
  if (!canCheckInTransition(from, to)) throw new InvalidTransitionError('check_in', from, to);
}
