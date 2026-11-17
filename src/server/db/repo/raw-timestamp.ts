/**
 * A timestamp as it comes back from a hand-written query.
 *
 * Drizzle's query builder parses a timestamptz into a `Date` because it knows
 * the column's type. `execute` does not: a subselect has no column to take a
 * type from, and the value arrives as `2026-07-15 15:40:00+00`. Typing these as
 * `Date` was a lie that would have surfaced as `startedAt.getTime is not a
 * function` on the page, so the conversion is explicit and accepts both shapes.
 */
export type RawTimestamp = Date | string;

export function toDate(value: RawTimestamp): Date {
  return value instanceof Date ? value : new Date(value);
}

export function toDateOrNull(value: RawTimestamp | null): Date | null {
  return value === null ? null : toDate(value);
}
