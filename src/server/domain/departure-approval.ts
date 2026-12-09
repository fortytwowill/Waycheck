import type { PhoneCoverage } from '../db/schema';

import { isInTheDark, type SourceCheckResult } from './source-check';

/**
 * Which Journeys need Approval before START (SPEC.md Journey lifecycle 4): the
 * Risk Score is above the threshold, phone coverage is not full, or part of the
 * drive falls outside the Daylight Window. A failed sun lookup counts as needing
 * Approval. Pure: the caller supplies the times and the answers.
 */

export type ApprovalReason = 'risk_score' | 'phone_coverage' | 'daylight_outside' | 'daylight_unknown';

type Daylight = SourceCheckResult['daylight'];

export type DaylightVerdict = { readonly kind: 'inside' } | { readonly kind: 'outside' } | { readonly kind: 'unknown' };

export interface DaylightWindow {
  readonly sunrise: Date;
  readonly sunset: Date;
}

interface SunTimes {
  readonly startSunrise: Date;
  readonly startSunset: Date;
  readonly destinationSunrise: Date;
  readonly destinationSunset: Date;
}

function instant(text: string | undefined): Date | undefined {
  if (!text) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** All four sun times, or undefined when either side's lookup failed or is unreadable. */
function sunTimes(daylight: Daylight): SunTimes | undefined {
  const { start, destination } = daylight;
  if (!start.ok || !destination.ok) return undefined;
  const startSunrise = instant(start.sunrise);
  const startSunset = instant(start.sunset);
  const destinationSunrise = instant(destination.sunrise);
  const destinationSunset = instant(destination.sunset);
  if (!startSunrise || !startSunset || !destinationSunrise || !destinationSunset) return undefined;
  return { startSunrise, startSunset, destinationSunrise, destinationSunset };
}

/** The start's sunrise to the destination's sunset: the span the texts name. */
export function daylightWindow(daylight: Daylight): DaylightWindow | null {
  const times = sunTimes(daylight);
  return times ? { sunrise: times.startSunrise, sunset: times.destinationSunset } : null;
}

export function daylightVerdict(input: {
  readonly departure: Date;
  readonly arrival: Date;
  readonly daylight: Daylight;
}): DaylightVerdict {
  const times = sunTimes(input.daylight);
  if (!times) return { kind: 'unknown' };
  const dark = isInTheDark({ departure: input.departure, arrival: input.arrival, ...times });
  return { kind: dark ? 'outside' : 'inside' };
}

/** The reasons in SPEC order, empty when the Journey can start without Approval. */
export function departureApprovalReasons(input: {
  readonly riskScore: number | null;
  readonly threshold: number;
  readonly phoneCoverage: PhoneCoverage | null;
  readonly daylight: DaylightVerdict;
}): ApprovalReason[] {
  const reasons: ApprovalReason[] = [];
  if (input.riskScore !== null && input.riskScore > input.threshold) reasons.push('risk_score');
  if (input.phoneCoverage === 'no' || input.phoneCoverage === 'unsure') reasons.push('phone_coverage');
  if (input.daylight.kind === 'outside') reasons.push('daylight_outside');
  if (input.daylight.kind === 'unknown') reasons.push('daylight_unknown');
  return reasons;
}

/** The `approval.reasons` column: written by `formatReasons`, read back here. */
export function formatReasons(reasons: readonly ApprovalReason[]): string {
  return reasons.join(',');
}

// shortcut: trusts the stored column, which only formatReasons writes; a hand-edited row with an unknown reason passes through, upgrade to a filter against the four values if rows are ever edited by hand
export function parseReasons(text: string): ApprovalReason[] {
  return text.split(',') as ApprovalReason[];
}
