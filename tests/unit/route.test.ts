import { describe, expect, it } from 'vitest';

import {
  decodePolyline,
  distanceToPathKm,
  estimatedDurationSec,
  routeFit,
  type RouteOption,
} from '@/server/domain/route';
import type { LatLng } from '@/server/domain/source-check';

/**
 * card:
 *   protects: the rules that turn a numbered Route into the expected arrival
 *     (`docs/adr/0014`): the Estimated Duration with its break allowance, the
 *     same-day and 14-hour fit, Google's encoded polyline, and how close a road
 *     event lies to the chosen path
 *   fails_when: a break is added at the wrong rate or rounded wrongly, a Route
 *     arriving after midnight or past 14 hours is accepted, a polyline decodes to
 *     the wrong coordinates, or an event beside the Route is measured as far away
 *   no_claim: does not call Google; the polyline sample is the one Google documents
 */

function option(estimated: number): RouteOption {
  return {
    description: 'Test Route',
    durationSec: estimated,
    distanceKm: 100,
    estimatedDurationSec: estimated,
    polyline: null,
  };
}

const ZONE = 'America/Edmonton';
/** 14:30 in Edmonton. */
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
/** 06:00 in Edmonton: fourteen hours from here still ends the same day. */
const EARLY = new Date('2026-07-15T12:00:00.000Z');

describe('estimatedDurationSec', () => {
  it('adds 10 minutes of break for every driving hour, in proportion, to the minute', () => {
    // 2 h 34 min driving: 25.7 min of break, rounded to 26 min.
    expect(estimatedDurationSec(9240)).toBe(10800);
    // 3 h driving: 30 min of break.
    expect(estimatedDurationSec(10800)).toBe(12600);
    // 1 h 17 min driving: 12.8 min of break, rounded to 13 min.
    expect(estimatedDurationSec(4620)).toBe(5400);
  });
});

describe('routeFit', () => {
  it('accepts a Route that arrives the same day and inside 14 hours', () => {
    expect(routeFit(DEPARTURE, option(12600), ZONE)).toBe('ok');
  });

  it('refuses a Route longer than the Journey limit, and takes exactly the limit', () => {
    expect(routeFit(EARLY, option(14 * 3600), ZONE)).toBe('ok');
    expect(routeFit(EARLY, option(14 * 3600 + 1), ZONE)).toBe('too_long');
  });

  it('refuses a Route that arrives on the next calendar day in the Company zone', () => {
    // 14:30 plus 11 hours 30 minutes is 02:00 the next morning.
    expect(routeFit(DEPARTURE, option(11.5 * 3600), ZONE)).toBe('next_day');
  });
});

describe('decodePolyline', () => {
  it("decodes Google's documented example to its three points", () => {
    const points = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(points).toHaveLength(3);
    expect(points[0]?.lat).toBeCloseTo(38.5, 5);
    expect(points[0]?.lng).toBeCloseTo(-120.2, 5);
    expect(points[1]?.lat).toBeCloseTo(40.7, 5);
    expect(points[1]?.lng).toBeCloseTo(-120.95, 5);
    expect(points[2]?.lat).toBeCloseTo(43.252, 5);
    expect(points[2]?.lng).toBeCloseTo(-126.453, 5);
  });

  it('decodes nothing from an empty line', () => {
    expect(decodePolyline('')).toEqual([]);
  });
});

describe('distanceToPathKm', () => {
  const calgary: LatLng = { lat: 51.0447, lng: -114.0719 };
  const banff: LatLng = { lat: 51.1784, lng: -115.5708 };
  const redDeer: LatLng = { lat: 52.2681, lng: -113.8112 };

  it('measures to the nearest segment of a multi-point path', () => {
    const path = [calgary, banff, redDeer];
    // Canmore lies beside the Calgary to Banff segment.
    expect(distanceToPathKm({ lat: 51.0891, lng: -115.3441 }, path)).toBeLessThan(25);
    // Red Deer is the last point of the path, so it is at distance zero from it.
    expect(distanceToPathKm(redDeer, path)).toBeCloseTo(0, 5);
  });

  it('measures a one-point path to that point', () => {
    expect(distanceToPathKm(calgary, [calgary])).toBe(0);
  });

  it('is infinitely far from a path with no points, so nothing counts as on it', () => {
    expect(distanceToPathKm(calgary, [])).toBe(Number.POSITIVE_INFINITY);
  });
});
