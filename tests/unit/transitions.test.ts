import { describe, expect, it } from 'vitest';

import { checkInState, consentStatus, journeyState, messageStatus } from '@/server/db/schema';
import type {
  ApprovalState,
  CheckInState,
  ConsentStatus,
  EnrolmentState,
  JourneyState,
  MessageStatus,
} from '@/server/db/schema';
import {
  CHECK_IN_EDGES,
  InvalidTransitionError,
  JOURNEY_EDGES,
  assertApprovalTransition,
  assertCheckInTransition,
  assertConsentTransition,
  assertJourneyTransition,
  assertMessageTransition,
  canApprovalTransition,
  assertEnrolmentTransition,
  canConsentTransition,
  canEnrolmentTransition,
  canCheckInTransition,
  assertIncidentTransition,
  canIncidentTransition,
  canJourneyTransition,
  canMessageTransition,
  consentStatusesInto,
  messageStatusesInto,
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
  ['flagged', 'acknowledged'],
  ['flagged', 'confirmed'],
  ['acknowledged', 'confirmed'],
  // A paused Check-in: an open Incident records it skipped rather than flagged.
  ['scheduled', 'skipped'],
  ['prompted', 'skipped'],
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

describe('approval edges', () => {
  const STATES: readonly ApprovalState[] = ['pending', 'approved', 'denied', 'withdrawn'];
  const ALLOWED: readonly (readonly [ApprovalState | null, ApprovalState])[] = [
    [null, 'pending'],
    ['pending', 'approved'],
    ['pending', 'denied'],
    ['pending', 'withdrawn'],
  ];

  // protects: an Approval is decided once; a decided one can never be flipped by a late text
  // fails_when: an edge out of approved, denied or withdrawn is allowed, or a listed edge throws
  // no_claim: does not prove the database row is written only through transitionApproval
  it('allows exactly the listed edges and refuses every other pair', () => {
    for (const from of [null, ...STATES]) {
      for (const to of STATES) {
        const listed = ALLOWED.some(([f, t]) => f === from && t === to);
        expect(canApprovalTransition(from, to), `${from} -> ${to}`).toBe(listed);
        if (listed) expect(() => assertApprovalTransition(from, to)).not.toThrow();
        else expect(() => assertApprovalTransition(from, to)).toThrow(InvalidTransitionError);
      }
    }
  });
});

describe('enrolment edges', () => {
  const STATES: readonly EnrolmentState[] = ['invited', 'submitted', 'approved', 'rejected', 'cancelled'];
  const ALLOWED: readonly (readonly [EnrolmentState | null, EnrolmentState])[] = [
    [null, 'invited'],
    ['invited', 'submitted'],
    ['invited', 'cancelled'],
    ['submitted', 'approved'],
    ['submitted', 'rejected'],
  ];

  // protects: an Admin's decision is final and an unanswered link cannot be approved
  // fails_when: an edge out of approved, rejected or cancelled is allowed, invited jumps to approved, or a listed edge throws
  // no_claim: does not prove the database row is written only through transitionEnrolment
  it('allows exactly the listed edges and refuses every other pair', () => {
    for (const from of [null, ...STATES]) {
      for (const to of STATES) {
        const listed = ALLOWED.some(([f, t]) => f === from && t === to);
        expect(canEnrolmentTransition(from, to), `${from} -> ${to}`).toBe(listed);
        if (listed) expect(() => assertEnrolmentTransition(from, to)).not.toThrow();
        else expect(() => assertEnrolmentTransition(from, to)).toThrow(InvalidTransitionError);
      }
    }
  });
});

describe('message edges', () => {
  const ALLOWED: readonly (readonly [MessageStatus | null, MessageStatus])[] = [
    [null, 'pending'],
    [null, 'sending'],
    [null, 'received'],
    ['pending', 'sending'],
    ['pending', 'sent'],
    ['sending', 'pending'],
    ['sending', 'sent'],
    ['sending', 'failed'],
    ['sent', 'delivered'],
    ['sent', 'undelivered'],
    ['sent', 'failed'],
  ];

  // protects: the outbox lifecycle in docs/BACKEND.md; every conditional update in
  //   message-log.ts takes its `where` from this table
  // fails_when: a settled row (delivered, undelivered, failed, received) can move again, a
  //   late `sent` can reach a row past `sent`, or a listed edge throws
  // no_claim: does not prove a write holds the claim; that is outbox.test.ts
  it('allows exactly the listed edges and refuses every other pair', () => {
    for (const from of [null, ...messageStatus.enumValues]) {
      for (const to of messageStatus.enumValues) {
        const listed = ALLOWED.some(([f, t]) => f === from && t === to);
        expect(canMessageTransition(from, to), `${from} -> ${to}`).toBe(listed);
        if (listed) expect(() => assertMessageTransition(from, to)).not.toThrow();
        else expect(() => assertMessageTransition(from, to)).toThrow(InvalidTransitionError);
      }
    }
  });
});

describe('consent edges', () => {
  const ALLOWED: readonly (readonly [ConsentStatus | null, ConsentStatus])[] = [
    [null, 'granted'],
    ['pending', 'granted'],
    ['granted', 'granted'],
    ['granted', 'revoked'],
    ['revoked', 'granted'],
  ];

  // protects: re-enrolling a removed Traveller is a declared edge, and nothing revokes a
  //   consent that was never granted
  // fails_when: revoked to granted is dropped (re-enrolment breaks), pending or revoked can be
  //   revoked, or a listed edge throws
  // no_claim: does not prove the person row is written only after the Enrolment is approved
  it('allows exactly the listed edges and refuses every other pair', () => {
    for (const from of [null, ...consentStatus.enumValues]) {
      for (const to of consentStatus.enumValues) {
        const listed = ALLOWED.some(([f, t]) => f === from && t === to);
        expect(canConsentTransition(from, to), `${from} -> ${to}`).toBe(listed);
        if (listed) expect(() => assertConsentTransition(from, to)).not.toThrow();
        else expect(() => assertConsentTransition(from, to)).toThrow(InvalidTransitionError);
      }
    }
  });
});

describe('the from-states a conditional update matches', () => {
  // protects: the SQL guards are the table, not a hand-written copy of it
  // fails_when: a derived list misses an existing from-state, includes "no row yet", or
  //   includes a state with no edge into the target
  // no_claim: does not prove each repo function uses the derived list
  it('are exactly the existing states with an edge into the target', () => {
    for (const to of messageStatus.enumValues) {
      const expected = messageStatus.enumValues.filter((from) => canMessageTransition(from, to));
      expect([...messageStatusesInto(to)].sort(), to).toEqual([...expected].sort());
    }
    for (const to of consentStatus.enumValues) {
      const expected = consentStatus.enumValues.filter((from) => canConsentTransition(from, to));
      expect([...consentStatusesInto(to)].sort(), to).toEqual([...expected].sort());
    }
  });
});

describe('incident edges', () => {
  // protects: an Incident opens once and is resolved once; a resolved one never reopens
  // fails_when: a resolved Incident can be reopened, or an open one moves back to open
  // no_claim: does not cover the one-open-per-Journey index (incident.test.ts)
  it('opens from nothing, resolves from open, and nothing leaves resolved', () => {
    expect(canIncidentTransition(null, 'open')).toBe(true);
    expect(canIncidentTransition('open', 'resolved')).toBe(true);
    expect(canIncidentTransition('resolved', 'open')).toBe(false);
    expect(canIncidentTransition('open', 'open')).toBe(false);
    expect(() => assertIncidentTransition('resolved', 'resolved')).toThrow(InvalidTransitionError);
  });
});
