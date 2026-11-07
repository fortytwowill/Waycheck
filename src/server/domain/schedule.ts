/**
 * When a Journey's Check-ins fall due. The table is docs/BACKEND.md:168.
 *
 * Under two hours there is one Check-in, at the midpoint. From two hours up,
 * one every 60 minutes after the start, strictly before arrival: the Arrival
 * prompt covers the arrival instant itself, and two texts at once is noise a
 * driver would have to read while moving.
 */

const MS_PER_MINUTE = 60_000;
const SHORT_JOURNEY_MS = 2 * 60 * MS_PER_MINUTE;
const CHECKIN_INTERVAL_MS = 60 * MS_PER_MINUTE;

/**
 * When a Journey that started at `startedAt` is actually due.
 *
 * A late `START` keeps the declared duration (docs/BACKEND.md "Check-in
 * schedule"), so the arrival the Check-ins and the Monitor alert are measured
 * against is `started_at` plus the declared duration, not the declared arrival.
 */
export function effectiveArrival(
  startedAt: Date,
  plannedDeparture: Date,
  expectedArrival: Date,
): Date {
  return new Date(startedAt.getTime() + (expectedArrival.getTime() - plannedDeparture.getTime()));
}

export function checkInDueTimes(start: Date, arrival: Date): readonly Date[] {
  const durationMs = arrival.getTime() - start.getTime();

  // parse-time refuses these, so reaching here is a caller bug. An empty
  // schedule is the safe answer: a negative loop would never terminate.
  if (durationMs <= 0) return [];

  if (durationMs < SHORT_JOURNEY_MS) {
    const midpointMinutes = Math.round(durationMs / 2 / MS_PER_MINUTE);
    return [new Date(start.getTime() + midpointMinutes * MS_PER_MINUTE)];
  }

  const due: Date[] = [];
  for (
    let instant = start.getTime() + CHECKIN_INTERVAL_MS;
    instant < arrival.getTime();
    instant += CHECKIN_INTERVAL_MS
  ) {
    due.push(new Date(instant));
  }
  return due;
}
