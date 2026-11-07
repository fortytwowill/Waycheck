import { describe, expect, it } from 'vitest';
import { FixedClock, systemClock } from '@/server/clock';

describe('FixedClock', () => {
  // protects: a test can place code at an exact instant without sleeping
  // fails_when: now() drifts from the constructed instant
  // no_claim: says nothing about systemClock's accuracy
  it('reports the instant it was constructed with', () => {
    const start = new Date('2026-03-01T08:00:00.000Z');
    const clock = new FixedClock(start);

    expect(clock.now().toISOString()).toBe('2026-03-01T08:00:00.000Z');
  });

  // protects: jobs can be tested at a due time by advancing the clock
  // fails_when: advanceMinutes moves the clock by the wrong amount, or not at all
  // no_claim: does not prove any job reads the clock it is given
  it('moves forward by whole minutes', () => {
    const clock = new FixedClock(new Date('2026-03-01T08:00:00.000Z'));

    clock.advanceMinutes(75);

    expect(clock.now().toISOString()).toBe('2026-03-01T09:15:00.000Z');
  });

  // protects: the reply-window and claim-timeout checks need sub-minute control
  // fails_when: advanceSeconds rounds to a minute or ignores the call
  // no_claim: nothing about leap seconds, which Date does not model
  it('moves forward by whole seconds', () => {
    const clock = new FixedClock(new Date('2026-03-01T08:00:00.000Z'));

    clock.advanceSeconds(90);

    expect(clock.now().toISOString()).toBe('2026-03-01T08:01:30.000Z');
  });

  // protects: a caller cannot move the clock by mutating what it was handed
  // fails_when: now() returns a shared Date, so setTime on it shifts the clock
  // no_claim: does not stop a caller that holds the FixedClock from calling set()
  it('returns a fresh Date on every read', () => {
    const clock = new FixedClock(new Date('2026-03-01T08:00:00.000Z'));

    const first = clock.now();
    first.setTime(0);

    expect(clock.now().toISOString()).toBe('2026-03-01T08:00:00.000Z');
    expect(clock.now()).not.toBe(first);
  });

  // protects: a constructor argument cannot be mutated later to move the clock
  // fails_when: the clock keeps a reference to the Date it was given
  // no_claim: none beyond protects
  it('does not keep a reference to the Date it was constructed with', () => {
    const start = new Date('2026-03-01T08:00:00.000Z');
    const clock = new FixedClock(start);

    start.setTime(0);

    expect(clock.now().toISOString()).toBe('2026-03-01T08:00:00.000Z');
  });

  // protects: an absolute jump, used to place a test at a declared departure
  // fails_when: set() is ignored or applies an offset instead of an absolute time
  // no_claim: none beyond protects
  it('can be placed at an absolute instant', () => {
    const clock = new FixedClock(new Date('2026-03-01T08:00:00.000Z'));

    clock.set(new Date('2026-07-04T23:45:00.000Z'));

    expect(clock.now().toISOString()).toBe('2026-07-04T23:45:00.000Z');
  });
});

describe('systemClock', () => {
  // protects: the production clock actually reads the wall clock
  // fails_when: systemClock is frozen at a build-time constant
  // no_claim: does not check precision; only that time advances or holds sanely
  it('returns a time near the present', () => {
    const before = Date.now();
    const observed = systemClock.now().getTime();
    const after = Date.now();

    expect(observed).toBeGreaterThanOrEqual(before);
    expect(observed).toBeLessThanOrEqual(after);
  });
});
