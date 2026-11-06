import { describe, expect, it } from 'vitest';

import { DECLARATION_STEPS, answerStep } from '@/server/domain/declaration';
import type { DeclaredSoFar } from '@/server/domain/declaration';

/**
 * card:
 *   protects: the declaration question order, the validation of every answer,
 *     and the hands-free block that keeps a Journey from starting
 *   fails_when: a step accepts an out-of-range answer, the order drifts from
 *     docs/BACKEND.md, hands-free NO stops blocking, or a step mutates the
 *     values declared so far
 *   no_claim: does not touch the database, the strike count or the idle timer;
 *     those live in the inbound handler in child 2
 */

const ZONE = 'America/Edmonton';
// 10:00 MST. November is past the daylight-saving change, so the offset is -7.
const NOW = new Date('2026-11-06T17:00:00.000Z');

function ctx(declared: DeclaredSoFar = {}) {
  return { now: NOW, zone: ZONE, declared };
}

describe('question order', () => {
  it('matches docs/BACKEND.md and holds only the five slice steps', () => {
    expect(DECLARATION_STEPS).toEqual([
      'start_point',
      'destination',
      'departure',
      'arrival',
      'hands_free',
    ]);
  });
});

describe('start_point and destination', () => {
  it('accepts a place and moves to the next step', () => {
    const outcome = answerStep('start_point', 'Calgary', ctx());
    expect(outcome).toEqual({
      kind: 'accepted',
      declared: { startPoint: 'Calgary' },
      nextStep: 'destination',
    });
  });

  it('trims surrounding whitespace before storing', () => {
    const outcome = answerStep('start_point', '  Calgary  ', ctx());
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.startPoint).toBe('Calgary');
  });

  it('refuses a single character', () => {
    expect(answerStep('start_point', 'C', ctx()).kind).toBe('invalid');
  });

  it('refuses over 100 characters', () => {
    expect(answerStep('destination', 'x'.repeat(101), ctx()).kind).toBe('invalid');
  });

  it('accepts exactly 2 and exactly 100 characters', () => {
    expect(answerStep('destination', 'Ab', ctx()).kind).toBe('accepted');
    expect(answerStep('destination', 'x'.repeat(100), ctx()).kind).toBe('accepted');
  });

  it('carries the start point forward when answering the destination', () => {
    const outcome = answerStep('destination', 'Red Deer', ctx({ startPoint: 'Calgary' }));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared).toEqual({ startPoint: 'Calgary', destination: 'Red Deer' });
    expect(outcome.nextStep).toBe('departure');
  });
});

describe('departure', () => {
  it('accepts a lenient time and stores an instant', () => {
    const outcome = answerStep('departure', '3pm', ctx({ startPoint: 'A', destination: 'B' }));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.departure?.toISOString()).toBe('2026-11-06T22:00:00.000Z');
    expect(outcome.nextStep).toBe('arrival');
  });

  it('refuses a bare hour', () => {
    expect(answerStep('departure', '3', ctx()).kind).toBe('invalid');
  });

  it('refuses a departure well in the past', () => {
    const outcome = answerStep('departure', '09:00', ctx());
    expect(outcome.kind).toBe('invalid');
  });

  it('allows a departure inside the past tolerance', () => {
    expect(answerStep('departure', '09:50', ctx()).kind).toBe('accepted');
  });
});

describe('arrival', () => {
  const declared: DeclaredSoFar = {
    startPoint: 'Calgary',
    destination: 'Red Deer',
    departure: new Date('2026-11-06T21:30:00.000Z'),
  };

  it('accepts a later time and moves to the last question', () => {
    const outcome = answerStep('arrival', '18:00', ctx(declared));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.arrival?.toISOString()).toBe('2026-11-07T01:00:00.000Z');
    expect(outcome.nextStep).toBe('hands_free');
  });

  it('refuses an arrival before the declared departure', () => {
    expect(answerStep('arrival', '10:00', ctx(declared)).kind).toBe('invalid');
  });

  it('refuses a Journey longer than the maximum', () => {
    const early: DeclaredSoFar = { ...declared, departure: new Date('2026-11-06T13:00:00.000Z') };
    // 06:00 MST to 23:00 MST is 17 hours.
    const outcome = answerStep('arrival', '23:00', { now: NOW, zone: ZONE, declared: early });
    expect(outcome.kind).toBe('invalid');
  });

  it('refuses an arrival when no departure has been declared', () => {
    expect(answerStep('arrival', '18:00', ctx({ startPoint: 'A', destination: 'B' })).kind).toBe(
      'invalid',
    );
  });
});

describe('hands_free', () => {
  const declared: DeclaredSoFar = {
    startPoint: 'Calgary',
    destination: 'Red Deer',
    departure: new Date('2026-11-06T21:30:00.000Z'),
    arrival: new Date('2026-11-07T01:00:00.000Z'),
  };

  it('completes the declaration on YES', () => {
    const outcome = answerStep('hands_free', 'YES', ctx(declared));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.handsFree).toBe(true);
    expect(outcome.nextStep).toBeNull();
  });

  it('accepts the short form Y', () => {
    const outcome = answerStep('hands_free', 'y', ctx(declared));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.handsFree).toBe(true);
  });

  it('blocks the Journey on NO', () => {
    expect(answerStep('hands_free', 'NO', ctx(declared))).toEqual({
      kind: 'blocked',
      reason: 'no_hands_free',
    });
  });

  it('refuses anything that is not yes or no', () => {
    expect(answerStep('hands_free', 'maybe', ctx(declared)).kind).toBe('invalid');
  });
});

describe('immutability', () => {
  it('never mutates the values declared so far', () => {
    const declared: DeclaredSoFar = { startPoint: 'Calgary' };
    const frozen = Object.freeze({ ...declared });

    const outcome = answerStep('destination', 'Red Deer', ctx(frozen));

    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(frozen).toEqual({ startPoint: 'Calgary' });
    expect(outcome.declared).not.toBe(frozen);
  });
});

describe('invalid answers carry a hint', () => {
  it('returns copy the handler can send without writing its own', () => {
    const outcome = answerStep('departure', 'nonsense', ctx());
    if (outcome.kind !== 'invalid') throw new Error('expected invalid');
    expect(outcome.hint.length).toBeGreaterThan(0);
    expect(outcome.hint).toContain('What time are you leaving today?');
  });
});
