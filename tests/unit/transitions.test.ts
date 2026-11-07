import { describe, expect, it } from 'vitest';

import { checkInState, journeyState } from '@/server/db/schema';
import type { CheckInState, JourneyState } from '@/server/db/schema';
import {
  CHECK_IN_EDGES,
  InvalidTransitionError,
  JOURNEY_EDGES,
  assertCheckInTransition,
  assertJourneyTransition,
  canCheckInTransition,
  canJourneyTransition,
} from '@/server/domain/transitions';

/**
 * card:
 *   protects: the two edge tables in docs/BACKEND.md, so a state can only be
 *     reached by a route the product has thought about
 *   fails_when: an unlisted edge is allowed, a listed edge throws, or the
 *     allowed set drifts from the tables in the doc
 *   no_claim: does not prove the database row changed, that the change is
 *     atomic with its message_log row, or that a job claimed the work; those
 *     are integration concerns in later steps
 */

/** docs/BACKEND.md:124. `null` is "no Journey row yet". */
const ALLOWED_JOURNEY: readonly (readonly [JourneyState | null, JourneyState])[] = [
  [null, 'declaring'],
  ['declaring', 'declaring'],
  ['declaring', 'cancelled'],
  ['declaring', 'expired'],
  ['declaring', 'ready'],
  ['ready', 'cancelled'],
  ['ready', 'expired'],
  ['ready', 'underway'],
  ['underway', 'arrived'],
];

/** docs/BACKEND.md:140. */
const ALLOWED_CHECK_IN: readonly (readonly [CheckInState, CheckInState])[] = [
  ['scheduled', 'prompted'],
  ['prompted', 'confirmed'],
  ['prompted', 'flagged'],
  ['flagged', 'confirmed'],
];

const JOURNEY_FROM: readonly (JourneyState | null)[] = [null, ...journeyState.enumValues];

function isAllowed<F, T>(pairs: readonly (readonly [F, T])[], from: F, to: T): boolean {
  return pairs.some(([f, t]) => f === from && t === to);
}

describe('journey edges', () => {
  it('exposes exactly the table in the doc', () => {
    const flattened = [...JOURNEY_EDGES].flatMap(([from, tos]) =>
      [...tos].map((to) => `${from ?? 'none'}->${to}`),
    );
    expect([...flattened].sort()).toEqual(
      ALLOWED_JOURNEY.map(([from, to]) => `${from ?? 'none'}->${to}`).sort(),
    );
  });

  for (const from of JOURNEY_FROM) {
    for (const to of journeyState.enumValues) {
      const allowed = isAllowed(ALLOWED_JOURNEY, from, to);
      const label = `${from ?? 'none'} to ${to}`;

      it(`${allowed ? 'allows' : 'refuses'} ${label}`, () => {
        expect(canJourneyTransition(from, to)).toBe(allowed);

        if (allowed) {
          expect(() => assertJourneyTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertJourneyTransition(from, to)).toThrow(InvalidTransitionError);
        }
      });
    }
  }
});

describe('check-in edges', () => {
  it('exposes exactly the table in the doc', () => {
    const flattened = [...CHECK_IN_EDGES].flatMap(([from, tos]) =>
      [...tos].map((to) => `${from}->${to}`),
    );
    expect([...flattened].sort()).toEqual(
      ALLOWED_CHECK_IN.map(([from, to]) => `${from}->${to}`).sort(),
    );
  });

  for (const from of checkInState.enumValues) {
    for (const to of checkInState.enumValues) {
      const allowed = isAllowed(ALLOWED_CHECK_IN, from, to);

      it(`${allowed ? 'allows' : 'refuses'} ${from} to ${to}`, () => {
        expect(canCheckInTransition(from, to)).toBe(allowed);

        if (allowed) {
          expect(() => assertCheckInTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertCheckInTransition(from, to)).toThrow(InvalidTransitionError);
        }
      });
    }
  }
});

describe('the error a refused edge throws', () => {
  it('names the entity and both states, so a log line is enough to debug', () => {
    let thrown: unknown;
    try {
      assertJourneyTransition('arrived', 'underway');
    } catch (error: unknown) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(InvalidTransitionError);
    const error = thrown as InvalidTransitionError;
    expect(error.name).toBe('InvalidTransitionError');
    expect(error.entity).toBe('journey');
    expect(error.from).toBe('arrived');
    expect(error.to).toBe('underway');
    expect(error.message).toContain('arrived');
    expect(error.message).toContain('underway');
  });

  it('calls a missing Journey "none" rather than printing null', () => {
    expect(() => assertJourneyTransition(null, 'underway')).toThrow(/none/);
  });
});
