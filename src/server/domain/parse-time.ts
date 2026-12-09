import { DEPARTURE_PAST_TOLERANCE_MIN, MAX_JOURNEY_HOURS } from '../config';
import { err, ok, type Result } from './result';
import { MS_PER_HOUR, MS_PER_MINUTE } from '../clock';
import { zoneOffsetMs } from './tz';

/**
 * A Traveller answers in Company local time; everything stored is an instant.
 * This module is the only place the two meet.
 *
 * Node 26 has no Temporal, so the zone offset is read back out of Intl rather
 * than computed. Doing it by hand is what makes the DST case in the tests pass:
 * a wall-clock answer on a change day maps to a different offset depending on
 * which side of 02:00 it falls, and subtracting local hour fields silently
 * mis-measures a Journey's duration across that boundary.
 */

export type TimeErrorCode =
  | 'unparseable'
  | 'out_of_range'
  | 'in_the_past'
  | 'departure_required'
  | 'before_departure'
  | 'too_long';

export interface TimeError {
  readonly code: TimeErrorCode;
}

export interface ParseTimeOptions {
  readonly now: Date;
  readonly zone: string;
  readonly kind: 'departure' | 'arrival';
  // `| undefined` is explicit because exactOptionalPropertyTypes is on and a
  // caller mid-declaration genuinely holds `Date | undefined`.
  readonly departure?: Date | undefined;
}

interface WallTime {
  readonly hour: number;
  readonly minute: number;
}

const WITH_MERIDIEM = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/;
const WITH_COLON = /^(\d{1,2}):(\d{2})$/;
const FOUR_DIGITS = /^(\d{2})(\d{2})$/;

/**
 * A bare run of one to three digits is deliberately not a time. "3" could be
 * 03:00 or 3 pm, and guessing would monitor a Traveller against an hour they
 * did not mean, so it is re-asked instead.
 */
function readWallTime(input: string): Result<WallTime, TimeError> {
  const text = input.trim().toLowerCase();

  const meridiem = WITH_MERIDIEM.exec(text);
  if (meridiem) {
    const rawHour = Number(meridiem[1]);
    const minute = meridiem[2] === undefined ? 0 : Number(meridiem[2]);
    // 1 to 12 only: "13pm" and "0pm" are mistakes, not times.
    if (rawHour < 1 || rawHour > 12 || minute > 59) return err({ code: 'out_of_range' });
    const hour = meridiem[3] === 'pm' ? (rawHour % 12) + 12 : rawHour % 12;
    return ok({ hour, minute });
  }

  const colon = WITH_COLON.exec(text);
  if (colon) {
    const hour = Number(colon[1]);
    const minute = Number(colon[2]);
    if (hour > 23 || minute > 59) return err({ code: 'out_of_range' });
    return ok({ hour, minute });
  }

  const four = FOUR_DIGITS.exec(text);
  if (four) {
    const hour = Number(four[1]);
    const minute = Number(four[2]);
    if (hour > 23 || minute > 59) return err({ code: 'out_of_range' });
    return ok({ hour, minute });
  }

  return err({ code: 'unparseable' });
}

/** The calendar date showing on a wall clock in `zone` at `instant`. */
function localDate(instant: Date, zone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);

  const field = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: field('year'), month: field('month'), day: field('day') };
}

/**
 * The instant at which a wall clock in `zone` reads the given date and time.
 *
 * The offset is sampled twice because the first sample is taken at the wrong
 * instant whenever the guess and the answer sit on opposite sides of a DST
 * change. An ambiguous repeated hour resolves to the first of the two.
 */
function wallTimeToInstant(
  date: { year: number; month: number; day: number },
  time: WallTime,
  zone: string,
): Date {
  const asIfUtc = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);

  const firstOffset = zoneOffsetMs(asIfUtc, zone);
  const firstGuess = asIfUtc - firstOffset;

  const secondOffset = zoneOffsetMs(firstGuess, zone);
  return new Date(secondOffset === firstOffset ? firstGuess : asIfUtc - secondOffset);
}

/**
 * The wall clock in `zone` at `instant`, as 24-hour `HH:MM`.
 *
 * docs/BACKEND.md fixes this form for every time in a text: a Monitor reading an
 * alert should not have to work out whether 3:00 means morning or afternoon.
 */
export function formatWallTime(instant: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(instant);

  const field = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  // Some ICU versions report midnight as 24.
  const hour = field('hour') === '24' ? '00' : field('hour');
  return `${hour}:${field('minute')}`;
}

/** "2 h 5 min", "2 h", "45 min": whole minutes, a zero part left out. */
export function formatDuration(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return [hours > 0 ? `${String(hours)} h` : '', minutes > 0 || hours === 0 ? `${String(minutes)} min` : '']
    .filter((part) => part !== '')
    .join(' ');
}

export function parseTime(input: string, opts: ParseTimeOptions): Result<Date, TimeError> {
  const wall = readWallTime(input);
  if (!wall.ok) return wall;

  // ADR 0002: Journeys are same-day, so the answer is always read as today in
  // the Company's zone. An arrival "before" its departure is therefore the
  // overnight case, and is refused rather than rolled into tomorrow.
  const instant = wallTimeToInstant(localDate(opts.now, opts.zone), wall.value, opts.zone);

  if (opts.kind === 'departure') {
    const minutesPast = (opts.now.getTime() - instant.getTime()) / MS_PER_MINUTE;
    if (minutesPast > DEPARTURE_PAST_TOLERANCE_MIN) return err({ code: 'in_the_past' });
    return ok(instant);
  }

  if (opts.departure === undefined) return err({ code: 'departure_required' });
  if (instant.getTime() <= opts.departure.getTime()) return err({ code: 'before_departure' });
  if (instant.getTime() - opts.departure.getTime() > MAX_JOURNEY_HOURS * MS_PER_HOUR) {
    return err({ code: 'too_long' });
  }

  return ok(instant);
}

/** Local midnight of a `YYYY-MM-DD` calendar date in `zone`. */
export function localDayStart(date: string, zone: string): Date {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return wallTimeToInstant({ year, month, day }, { hour: 0, minute: 0 }, zone);
}

/** The `YYYY-MM-DD` calendar date showing on a wall clock in `zone` at `instant`. */
export function formatLocalDate(instant: Date, zone: string): string {
  const { year, month, day } = localDate(instant, zone);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The instant whose UTC reading equals the wall clock in `zone` at `instant`.
 * A spreadsheet date cell has no zone, so it must hold the local wall clock.
 */
export function wallClockAsUtc(instant: Date, zone: string): Date {
  return new Date(instant.getTime() + zoneOffsetMs(instant.getTime(), zone));
}
