import { describe, expect, it } from 'vitest';
import {
  formatLocalDate,
  localDayStart,
  parseTime,
  wallClockAsUtc,
} from '@/server/domain/parse-time';

const ZONE = 'America/Edmonton';

/**
 * Criterion 6. Every instant below is checked in UTC on purpose: a Traveller
 * answers in Company local time, and the bug this file exists to catch is
 * local-time arithmetic that happens to work in UTC.
 *
 * 2026-07-15 is mid-summer, so Edmonton is MDT (UTC-6) under every tzdata
 * release. That is why the fixtures sit there: the November rule change that
 * put Alberta on permanent daylight time cannot move this date.
 */
describe('parseTime', () => {
  const now = new Date('2026-07-15T16:00:00.000Z'); // 10:00 MDT

  // protects: amendment 2. A driver who texts "3pm" has their Journey declared
  //           instead of burning one of MAX_BAD_INPUT strikes
  // fails_when: only HH:MM parses, so three natural answers cancel the Journey
  // no_claim: says nothing about which wording the question uses
  it.each([
    ['14:30', '2026-07-15T20:30:00.000Z'],
    ['1430', '2026-07-15T20:30:00.000Z'],
    ['3pm', '2026-07-15T21:00:00.000Z'],
    ['3 pm', '2026-07-15T21:00:00.000Z'],
    ['3:00 pm', '2026-07-15T21:00:00.000Z'],
    ['3:00pm', '2026-07-15T21:00:00.000Z'],
    ['3PM', '2026-07-15T21:00:00.000Z'],
    ['2:30 PM', '2026-07-15T20:30:00.000Z'],
    ['  14:30  ', '2026-07-15T20:30:00.000Z'],
  ])('accepts %s as a departure', (input, expected) => {
    const result = parseTime(input, { now, zone: ZONE, kind: 'departure' });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.toISOString()).toBe(expected);
  });

  // protects: a four-digit answer is a time, a three-digit one is ambiguous
  //           between 9:30 and 93:0, so it must be re-asked rather than guessed
  // fails_when: the digit-only branch accepts any run of digits
  // no_claim: does not accept five or more digits
  it('accepts a four-digit time but not a three-digit one', () => {
    const early = new Date('2026-07-15T14:00:00.000Z'); // 08:00 MST

    const four = parseTime('0930', { now: early, zone: ZONE, kind: 'departure' });
    expect(four.ok).toBe(true);
    expect(four.ok && four.value.toISOString()).toBe('2026-07-15T15:30:00.000Z');

    expect(parseTime('930', { now: early, zone: ZONE, kind: 'departure' }).ok).toBe(false);
  });

  // protects: a bare number is not a time. Accepting "3" would silently declare
  //           03:00 and a Traveller would be monitored against the wrong hour
  // fails_when: a single digit is read as an hour
  // no_claim: does not define what the re-prompt says
  it.each([
    ['3', 'bare hour'],
    ['25:00', 'hour out of range'],
    ['14:60', 'minute out of range'],
    ['', 'empty'],
    ['soon', 'words'],
    ['13pm', 'meridiem with a 24-hour hour'],
    ['0pm', 'meridiem with hour zero'],
  ])('rejects %s (%s)', (input) => {
    const result = parseTime(input, { now, zone: ZONE, kind: 'departure' });

    expect(result.ok).toBe(false);
  });

  // protects: DEPARTURE_PAST_TOLERANCE_MIN. A Traveller declaring at 10:00 for
  //           a 09:00 departure has probably mistyped, and a Journey timed from
  //           the past would schedule Check-ins that are already overdue
  // fails_when: the tolerance is dropped, or applied in the wrong direction
  // no_claim: does not test the boundary minute itself
  it('accepts a departure just past, and rejects one well past', () => {
    const justPast = parseTime('09:50', { now, zone: ZONE, kind: 'departure' });
    expect(justPast.ok).toBe(true);

    const wellPast = parseTime('09:00', { now, zone: ZONE, kind: 'departure' });
    expect(wellPast).toEqual({ ok: false, error: { code: 'in_the_past' } });
  });

  // protects: ADR 0002, same-day Journeys only. The parser builds today in the
  //           Company zone, so an arrival "before" departure is the overnight
  //           case and must be refused rather than rolled to tomorrow
  // fails_when: the parser rolls an earlier arrival into the next day, creating
  //           an overnight Journey the slice cannot monitor
  // no_claim: does not cover a Daylight Window, which is a later issue
  it('rejects an arrival that would fall before its departure', () => {
    const late = new Date('2026-07-15T04:00:00.000Z'); // 22:00 MST on Nov 5
    const departure = parseTime('23:00', { now: late, zone: ZONE, kind: 'departure' });
    expect(departure.ok).toBe(true);

    const arrival = parseTime('02:00', {
      now: late,
      zone: ZONE,
      kind: 'arrival',
      departure: departure.ok ? departure.value : undefined,
    });

    expect(arrival).toEqual({ ok: false, error: { code: 'before_departure' } });
  });

  // protects: MAX_JOURNEY_HOURS. A 15-hour declared Journey is either a typo or
  //           out of scope, and either way must not be accepted
  // fails_when: the duration cap is missing or compares the wrong pair
  // no_claim: does not test the boundary at exactly 14 hours
  it('rejects a duration over MAX_JOURNEY_HOURS', () => {
    const early = new Date('2026-07-15T11:00:00.000Z'); // 05:00 MST
    const departure = parseTime('06:00', { now: early, zone: ZONE, kind: 'departure' });
    expect(departure.ok).toBe(true);

    const arrival = parseTime('21:00', {
      now: early,
      zone: ZONE,
      kind: 'arrival',
      departure: departure.ok ? departure.value : undefined,
    });

    expect(arrival).toEqual({ ok: false, error: { code: 'too_long' } });
  });

  // protects: the duration cap measures real elapsed time, not wall-clock
  //           subtraction. On 2026-03-08 Edmonton puts the clock forward an
  //           hour, so 00:30 to 03:00 is an hour and a half, not two and a half
  // fails_when: duration is computed by subtracting local hour fields, which
  //           over-counts across a spring-forward and under-counts across a fall-back
  // no_claim: does not cover the fall-back direction. The autumn transition is
  //           deliberately not used: tzdata 2026e puts Alberta on permanent
  //           daylight time, so there is no autumn transition after 2026 to
  //           test against, while the spring one exists under both releases.
  //           See docs/TESTING.md, "the tests pin a stale time-zone rule"
  it('measures duration across a DST change in real time', () => {
    const dstDay = new Date('2026-03-08T07:00:00.000Z'); // 00:00 MST
    const departure = parseTime('00:30', { now: dstDay, zone: ZONE, kind: 'departure' });
    expect(departure.ok).toBe(true);
    // 00:30 is still MST, so UTC-7.
    expect(departure.ok && departure.value.toISOString()).toBe('2026-03-08T07:30:00.000Z');

    const arrival = parseTime('03:00', {
      now: dstDay,
      zone: ZONE,
      kind: 'arrival',
      departure: departure.ok ? departure.value : undefined,
    });

    expect(arrival.ok).toBe(true);
    // 03:00 is MDT by then, so the instant is 09:00Z: an hour and a half later,
    // though the local hour fields differ by two and a half.
    expect(arrival.ok && arrival.value.toISOString()).toBe('2026-03-08T09:00:00.000Z');
  });

  // protects: an arrival needs its departure to be checked against. Calling it
  //           without one is a programming error, not a Traveller error
  // fails_when: a missing departure is silently treated as valid
  // no_claim: does not say how the caller should recover
  it('refuses an arrival with no departure supplied', () => {
    const result = parseTime('18:00', { now, zone: ZONE, kind: 'arrival' });

    expect(result).toEqual({ ok: false, error: { code: 'departure_required' } });
  });

  // protects: the ordinary case, so the tests above cannot all pass vacuously
  // fails_when: a valid same-day arrival is rejected
  // no_claim: does not check Check-in scheduling, which schedule.ts owns
  it('accepts a valid same-day arrival', () => {
    const departure = parseTime('14:30', { now, zone: ZONE, kind: 'departure' });
    const arrival = parseTime('18:00', {
      now,
      zone: ZONE,
      kind: 'arrival',
      departure: departure.ok ? departure.value : undefined,
    });

    expect(arrival.ok).toBe(true);
    expect(arrival.ok && arrival.value.toISOString()).toBe('2026-07-16T00:00:00.000Z');
  });
});

describe('local date helpers', () => {
  // protects: a Report period starts at the Company's local midnight, even on a DST change day
  // fails_when: midnight is computed as UTC midnight or ignores the spring-forward offset
  // no_claim: does not cover the fall-back day
  it('finds local midnight on the spring-forward day', () => {
    expect(localDayStart('2026-03-08', ZONE).toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  // protects: the date a Journey is filed under is the local one, not the UTC one
  // fails_when: 02:00Z on the 16th is reported as the 16th rather than the 15th
  // no_claim: says nothing about display formatting
  it('formats the local calendar date', () => {
    expect(formatLocalDate(new Date('2026-07-16T02:00:00.000Z'), ZONE)).toBe('2026-07-15');
  });

  // protects: spreadsheet date cells read as the local wall clock the Monitor sees
  // fails_when: the offset is not applied, or applied in the wrong direction
  // no_claim: does not cover how the workbook library renders the cell
  it('shifts an instant so its UTC reading is the local wall clock', () => {
    expect(wallClockAsUtc(new Date('2026-07-15T16:00:00.000Z'), ZONE).getUTCHours()).toBe(10);
  });
});
