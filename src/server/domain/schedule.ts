import { addMinutes, MS_PER_MINUTE } from '../clock';

/**
 * When a Journey's Check-ins fall due. The table is docs/BACKEND.md:168.
 *
 * Under two hours there is one Check-in, at the midpoint. From two hours up,
 * one every 60 minutes after the start, strictly before arrival: the Arrival
 * prompt covers the arrival instant itself, and two texts at once is noise a
 * driver would have to read while moving.
 */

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
    return [addMinutes(start, midpointMinutes)];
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

export interface DueArrivalInput {
  readonly id: string;
  readonly startedAt: Date | null;
  readonly plannedDeparture: Date | null;
  readonly expectedArrival: Date | null;
  readonly arrivalExtendedTo: Date | null;
}

/**
 * When an underway Journey's Traveller is due: the latest Arrival Extension
 * when there is one, otherwise the declared duration counted from the real start.
 */
export function dueArrival(j: DueArrivalInput): Date {
  if (j.arrivalExtendedTo) return j.arrivalExtendedTo;
  if (!j.startedAt || !j.plannedDeparture || !j.expectedArrival) {
    throw new Error(`journey ${j.id} is underway without a departure, arrival or start time`);
  }
  return effectiveArrival(j.startedAt, j.plannedDeparture, j.expectedArrival);
}

/**
 * Dedupe or job key for one arrival round. Round 0 keeps the original key, so
 * nothing written before Arrival Extensions existed changes; the `:x` marker
 * cannot collide with the `:f` Fallback marker `parseRung` reads.
 */
export function arrivalRoundKey(prefix: string, journeyId: string, extensionCount: number): string {
  return extensionCount === 0
    ? `${prefix}:${journeyId}`
    : `${prefix}:${journeyId}:x${extensionCount}`;
}

/**
 * Check-ins an Arrival Extension adds: the schedule for the longer Journey,
 * keeping only times still ahead of the last one already scheduled and of now.
 */
export function addedCheckInTimes(
  startedAt: Date,
  newArrival: Date,
  lastDueAt: Date | null,
  now: Date,
): readonly Date[] {
  const floor = Math.max((lastDueAt ?? startedAt).getTime(), now.getTime());
  return checkInDueTimes(startedAt, newArrival).filter((t) => t.getTime() > floor);
}
