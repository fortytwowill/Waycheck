import { describe, expect, it } from 'vitest';

import {
  daylightVerdict,
  daylightWindow,
  departureApprovalReasons,
  formatReasons,
  parseReasons,
} from '@/server/domain/departure-approval';
import type { SourceCheckResult } from '@/server/domain/source-check';

/**
 * card:
 *   protects: which Journeys need Approval before START (SPEC.md Journey
 *     lifecycle 4): the Risk Score above the threshold, phone coverage that is not
 *     full, and any part of the drive outside the Daylight Window, with a failed
 *     sun lookup counted as needing Approval
 *   fails_when: a drive that starts before sunrise or ends after sunset passes
 *     unchecked, a time exactly at sunset is treated as dark, a failed sun lookup
 *     is read as daylight, a Risk Score equal to the threshold triggers Approval,
 *     or the reasons come out in another order than the texts name them
 *   no_claim: the sun times are fixtures, not what sunrise-sunset.org answers; the
 *     threshold is passed in, so this says nothing about its value
 */

const SUNRISE = '2026-07-15T11:30:00.000Z';
const SUNSET = '2026-07-16T04:00:00.000Z';
const LIT: SourceCheckResult['daylight'] = {
  start: { ok: true, detail: '', sunrise: SUNRISE, sunset: SUNSET },
  destination: { ok: true, detail: '', sunrise: SUNRISE, sunset: SUNSET },
};
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
const ARRIVAL = new Date('2026-07-16T00:00:00.000Z');
const THRESHOLD = 5;

describe('daylightWindow', () => {
  it('spans the start sunrise to the destination sunset, and is null when a side failed', () => {
    expect(daylightWindow(LIT)).toEqual({ sunrise: new Date(SUNRISE), sunset: new Date(SUNSET) });
    const failed: SourceCheckResult['daylight'] = {
      ...LIT,
      destination: { ok: false, detail: 'sunrise-sunset.org answered nothing readable.' },
    };
    expect(daylightWindow(failed)).toBeNull();
  });
});

describe('daylightVerdict', () => {
  it('is inside when the whole drive is in daylight', () => {
    expect(daylightVerdict({ departure: DEPARTURE, arrival: ARRIVAL, daylight: LIT })).toEqual({
      kind: 'inside',
    });
  });

  it('is outside when the drive leaves before sunrise', () => {
    const early = new Date(new Date(SUNRISE).getTime() - 1);
    expect(daylightVerdict({ departure: early, arrival: ARRIVAL, daylight: LIT })).toEqual({
      kind: 'outside',
    });
  });

  it('is outside when the drive arrives after sunset, and inside exactly at sunset', () => {
    const late = new Date(new Date(SUNSET).getTime() + 1);
    expect(daylightVerdict({ departure: DEPARTURE, arrival: late, daylight: LIT })).toEqual({
      kind: 'outside',
    });
    expect(
      daylightVerdict({ departure: DEPARTURE, arrival: new Date(SUNSET), daylight: LIT }),
    ).toEqual({ kind: 'inside' });
  });

  it('is unknown when either sun lookup failed, never daylight', () => {
    const failed: SourceCheckResult['daylight'] = {
      ...LIT,
      start: { ok: false, detail: 'sunrise-sunset.org answered nothing readable.' },
    };
    expect(daylightVerdict({ departure: DEPARTURE, arrival: ARRIVAL, daylight: failed })).toEqual({
      kind: 'unknown',
    });
  });
});

describe('departureApprovalReasons', () => {
  const inside = { kind: 'inside' } as const;

  it('gives the reasons in order, and none when the Journey can start unapproved', () => {
    expect(
      departureApprovalReasons({
        riskScore: 9,
        threshold: THRESHOLD,
        phoneCoverage: 'no',
        daylight: { kind: 'outside' },
      }),
    ).toEqual(['risk_score', 'phone_coverage', 'daylight_outside']);
    expect(
      departureApprovalReasons({ riskScore: null, threshold: THRESHOLD, phoneCoverage: 'yes', daylight: inside }),
    ).toEqual([]);
  });

  it('triggers on a Risk Score above the threshold, not at it', () => {
    const at = { riskScore: THRESHOLD, threshold: THRESHOLD, phoneCoverage: 'yes', daylight: inside } as const;
    expect(departureApprovalReasons({ ...at, riskScore: THRESHOLD })).toEqual([]);
    expect(departureApprovalReasons({ ...at, riskScore: THRESHOLD + 1 })).toEqual(['risk_score']);
  });

  it('triggers on phone coverage that is not full, and on an unknown sun lookup', () => {
    const base = { riskScore: null, threshold: THRESHOLD, daylight: inside } as const;
    expect(departureApprovalReasons({ ...base, phoneCoverage: 'unsure' })).toEqual(['phone_coverage']);
    expect(departureApprovalReasons({ ...base, phoneCoverage: 'no' })).toEqual(['phone_coverage']);
    expect(
      departureApprovalReasons({ ...base, phoneCoverage: 'yes', daylight: { kind: 'unknown' } }),
    ).toEqual(['daylight_unknown']);
  });
});

describe('the stored reasons', () => {
  it('round-trip through the approval column, in the order they were given', () => {
    const reasons = ['phone_coverage', 'daylight_outside'] as const;
    expect(parseReasons(formatReasons(reasons))).toEqual(['phone_coverage', 'daylight_outside']);
  });
});
