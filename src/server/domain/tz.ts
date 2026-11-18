import { MS_PER_MINUTE } from '../clock';

/**
 * The time-zone offset a runtime computes, and the probe that exposes a
 * disagreement between two runtimes.
 *
 * Waycheck converts a Traveller's declared wall-clock time to an instant with
 * `Intl`, which reads the tzdata bundled with the running process. That is the
 * right design: it follows a law change without a code change, which is why
 * `parse-time.ts` tracked Alberta's move to permanent daylight time by itself.
 *
 * The hazard is two processes disagreeing. A `web` that reads UTC-7 and a
 * `worker` that reads UTC-6 would schedule a Check-in an hour from where the
 * Traveller was told it would be, and neither would log anything wrong. This
 * module is the measurement; `src/server/tz-guard.ts` is what refuses to start.
 */

/**
 * The instant the offset is measured at.
 *
 * Deliberately after October 2026, because that is where the releases disagree:
 * tzdata 2026a has `America/Edmonton` back on UTC-7 by January, and 2026e keeps
 * it on UTC-6 for good. A probe inside the summer would agree everywhere and
 * catch nothing.
 */
export const TZ_PROBE_INSTANT = new Date('2027-01-15T12:00:00.000Z');

/** The tzdata release this runtime carries, or `unknown` on a build without it. */
export function runtimeTzdata(): string {
  return process.versions.tz ?? 'unknown';
}

/**
 * How far `zone` is from UTC at `instantMs`, in milliseconds. Positive east of
 * Greenwich, so Edmonton on standard time is -25_200_000.
 *
 * Reads the offset back out of `Intl` rather than assuming one. `parse-time.ts`
 * turns a Traveller's wall-clock time into an instant with this same function,
 * so the schedule and the start-up probe cannot disagree about what this
 * runtime believes.
 */
export function zoneOffsetMs(instantMs: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));

  const field = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  // en-US with hour12:false reports midnight as 24 in some ICU versions.
  const hour = field('hour') === 24 ? 0 : field('hour');

  const asIfUtc = Date.UTC(
    field('year'),
    field('month') - 1,
    field('day'),
    hour,
    field('minute'),
    field('second'),
  );

  return asIfUtc - instantMs;
}

/** Minutes from UTC in `zone` at `instant`. Negative west of Greenwich, so Edmonton on standard time is -420. */
export function zoneOffsetMinutes(zone: string, instant: Date = TZ_PROBE_INSTANT): number {
  return zoneOffsetMs(instant.getTime(), zone) / MS_PER_MINUTE;
}
