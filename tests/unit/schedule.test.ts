import { describe, expect, it } from 'vitest';
import {
  addedCheckInTimes,
  arrivalRoundKey,
  checkInDueTimes,
  dueArrival,
} from '@/server/domain/schedule';

const START = new Date('2026-07-15T20:30:00.000Z');

/** Minutes after START, for readable expectations. */
function at(minutes: number): string {
  return new Date(START.getTime() + minutes * 60_000).toISOString();
}

function offsets(start: Date, durationMinutes: number): number[] {
  const arrival = new Date(start.getTime() + durationMinutes * 60_000);
  return checkInDueTimes(start, arrival).map((d) => (d.getTime() - start.getTime()) / 60_000);
}

/**
 * Criterion 7: the worked examples in docs/BACKEND.md:172 and
 * docs/TESTING.md:45. The 6 h case appears only in the latter.
 */
describe('checkInDueTimes', () => {
  // protects: the five worked examples exactly as the design documents state
  //           them. These are the schedule a Monitor's alerts depend on
  // fails_when: the boundary at 2 hours, or the strictly-before-arrival rule,
  //           is off by one interval, so a Traveller is prompted after they
  //           have already arrived, or not prompted at all
  // no_claim: does not cover the rest-stop Check-in every 4 hours, a later issue
  it.each([
    [90, [45], 'under 2 hours: one at the midpoint'],
    [120, [60], 'exactly 2 hours'],
    [180, [60, 120], '3 hours'],
    [360, [60, 120, 180, 240, 300], '6 hours'],
    [420, [60, 120, 180, 240, 300, 360], '7 hours'],
  ])('a %i minute Journey is due at %j (%s)', (duration, expected) => {
    expect(offsets(START, duration)).toEqual(expected);
  });

  // protects: a Check-in is never scheduled at the arrival instant, because the
  //           Arrival prompt covers that moment and two texts at once is noise
  // fails_when: the comparison becomes "at or before arrival"
  // no_claim: says nothing about the Arrival prompt's own timing
  it('never schedules a Check-in at the arrival instant', () => {
    const arrival = new Date(START.getTime() + 120 * 60_000);

    const due = checkInDueTimes(START, arrival);

    expect(due.every((d) => d.getTime() < arrival.getTime())).toBe(true);
  });

  // protects: returns real instants, not minute offsets, so jobs can be
  //           enqueued directly against them
  // fails_when: the function returns numbers, or dates in the wrong zone
  // no_claim: does not check how the jobs are enqueued
  it('returns instants derived from the start', () => {
    const arrival = new Date(START.getTime() + 180 * 60_000);

    const due = checkInDueTimes(START, arrival);

    expect(due.map((d) => d.toISOString())).toEqual([at(60), at(120)]);
  });

  // protects: a Journey whose arrival is at or before its start has no Check-in
  //           schedule. parse-time rejects this, so reaching here is a bug, and
  //           an empty list is safer than a negative loop that never terminates
  // fails_when: the loop runs backwards or returns a midpoint in the past
  // no_claim: does not replace parse-time's validation
  it.each([
    [0, 'zero length'],
    [-60, 'arrival before start'],
  ])('returns nothing for a %i minute Journey (%s)', (duration) => {
    expect(offsets(START, duration)).toEqual([]);
  });

  // protects: the midpoint of an odd-length short Journey lands on a whole
  //           minute, because a due time with stray seconds makes job timing
  //           and test expectations drift
  // fails_when: the midpoint is not rounded
  // no_claim: does not specify rounding direction for a half minute
  it('puts a short Journey midpoint on a whole minute', () => {
    const due = checkInDueTimes(START, new Date(START.getTime() + 95 * 60_000));

    expect(due).toHaveLength(1);
    expect(due[0]!.getTime() % 60_000).toBe(0);
  });
});

describe('dueArrival', () => {
  const base = {
    id: 'j1',
    startedAt: START,
    plannedDeparture: new Date(START.getTime() - 30 * 60_000),
    expectedArrival: new Date(START.getTime() + 150 * 60_000),
    arrivalExtendedTo: null,
  };

  // protects: the Monitor alert and arrival prompt wait for the extended time, not the declared one
  // fails_when: an Arrival Extension is ignored, or a late start is measured from the declared arrival
  // no_claim: does not cover the schedule of Check-ins
  it('returns the extension when set, otherwise start plus the declared duration', () => {
    const extended = new Date(START.getTime() + 400 * 60_000);
    expect(dueArrival({ ...base, arrivalExtendedTo: extended })).toEqual(extended);
    expect(dueArrival(base).toISOString()).toBe(at(180));
  });

  // protects: invariant 1, a half-written underway Journey is a loud bug, not a silent wrong time
  // fails_when: a missing field yields an Invalid Date
  // no_claim: does not say how the job reports the error
  it('throws for an underway Journey missing its times', () => {
    expect(() => dueArrival({ ...base, startedAt: null })).toThrow(/j1/);
  });
});

describe('arrivalRoundKey', () => {
  // protects: round 0 keeps every key written before extensions existed; later rounds never collide
  // fails_when: round 0 gains a suffix (existing rows stop deduping) or two rounds share a key
  // no_claim: does not cover the Fallback marker parsing in delivery.ts
  it('leaves round 0 alone and marks later rounds', () => {
    expect(arrivalRoundKey('arrival_prompt', 'j1', 0)).toBe('arrival_prompt:j1');
    expect(arrivalRoundKey('arrival_prompt', 'j1', 2)).toBe('arrival_prompt:j1:x2');
  });
});

describe('addedCheckInTimes', () => {
  const min = (m: number): Date => new Date(START.getTime() + m * 60_000);
  const offsetsOf = (dates: readonly Date[]): number[] =>
    dates.map((d) => (d.getTime() - START.getTime()) / 60_000);

  // protects: an extension adds only Check-ins still ahead, never repeating one already scheduled
  // fails_when: the old schedule is re-added, or a time in the past is scheduled
  // no_claim: does not say how rows are numbered
  it.each([
    [180, 90, 300, 120, [180, 240]],
    [90, 100, 180, 45, [120]],
    [180, 185, 200, 120, []],
  ])(
    'a %i minute Journey extended at +%i min to +%i min adds %j',
    (_original, extendedAt, newArrival, lastDue, expected) => {
      expect(offsetsOf(addedCheckInTimes(START, min(newArrival), min(lastDue), min(extendedAt)))).toEqual(expected);
    },
  );
});
