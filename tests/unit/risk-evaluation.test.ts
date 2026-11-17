import { describe, expect, it } from 'vitest';

import { buildRiskEvaluation, type EvaluationInput } from '@/server/domain/risk-evaluation';
import type { SourceCheckResult } from '@/server/domain/source-check';

/**
 * card:
 *   protects: the risk evaluation a Monitor or Approver reads (`docs/adr/0011`):
 *     the Traveller's own answers beside what the outside sources said, with a
 *     flag only where the two disagree, and points that come from the
 *     Traveller's answers alone
 *   fails_when: a source reporting worse weather, a dark departure the Traveller
 *     denied, or a Journey shorter than the drive goes unflagged; the same answer
 *     as the source is flagged; a Journey never checked reads as checked; or an
 *     incomplete declaration shows points
 *   no_claim: does not call any source or read the database, and says nothing
 *     about whether a source's answer is true
 */

const ZONE = 'America/Edmonton';
/** 14:30 and 18:00 in America/Edmonton on 15 July. */
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
const ARRIVAL = new Date('2026-07-16T00:00:00.000Z');
const CHECKED_AT = new Date('2026-07-15T19:00:00.000Z');

const ANSWERS: EvaluationInput['answers'] = {
  minutesSlept: 420,
  physicalCondition: 1,
  mentalCondition: 1,
  declaredWeather: 'clear',
  declaredWeatherNote: null,
  declaredRoad: 'dry',
  declaredRoadNote: null,
  nightTravel: 'no',
  phoneCoverage: 'yes',
};

const DAYLIGHT = {
  ok: true,
  detail: '',
  sunrise: '2026-07-15T11:30:00.000Z',
  sunset: '2026-07-16T04:00:00.000Z',
} as const;

function result(change: Partial<SourceCheckResult> = {}): SourceCheckResult {
  return {
    places: {
      start: { ok: true, detail: 'Calgary, AB, Canada', query: 'Calgary', address: 'Calgary, AB, Canada' },
      destination: { ok: true, detail: 'Banff, AB, Canada', query: 'Banff', address: 'Banff, AB, Canada' },
    },
    weather: {
      start: { ok: true, detail: 'Sunny', condition: 'clear', description: 'Sunny', temperatureC: 18.4 },
      destination: { ok: true, detail: 'Sunny', condition: 'clear', description: 'Sunny' },
    },
    daylight: { start: DAYLIGHT, destination: DAYLIGHT },
    route: { ok: true, detail: '', durationSec: 5100, distanceKm: 127 },
    roads: { feeds: [], events: [] },
    ...change,
  };
}

function evaluate(change: Partial<EvaluationInput> = {}) {
  return buildRiskEvaluation({
    zone: ZONE,
    departure: DEPARTURE,
    arrival: ARRIVAL,
    answers: ANSWERS,
    sources: { checkedAt: CHECKED_AT, result: result() },
    ...change,
  });
}

function row(evaluation: ReturnType<typeof evaluate>, factor: string) {
  const found = evaluation.rows.find((candidate) => candidate.factor === factor);
  if (!found) throw new Error(`no ${factor} row`);
  return found;
}

describe('the rows', () => {
  it('lists the eight questions in order with the Traveller words and the points they earned', () => {
    const evaluation = evaluate({
      answers: { ...ANSWERS, minutesSlept: 450, declaredWeather: 'other', declaredWeatherNote: 'smoke' },
    });

    expect(evaluation.rows.map((r) => r.factor)).toEqual([
      'sleep',
      'physical',
      'mental',
      'weather',
      'roads',
      'night',
      'coverage',
      'duration',
    ]);
    expect(row(evaluation, 'sleep')).toMatchObject({ traveller: '7.5 hours', points: 0, sources: null });
    expect(row(evaluation, 'weather')).toMatchObject({ traveller: 'Other: smoke', points: 1 });
    expect(row(evaluation, 'duration').traveller).toBe('3 h 30 min, 14:30–18:00');
    expect(evaluation.checkedAt).toEqual(CHECKED_AT);
  });

  it('gives every row null points when an answer is missing', () => {
    const evaluation = evaluate({ answers: { ...ANSWERS, declaredRoad: null } });

    expect(evaluation.rows.every((r) => r.points === null)).toBe(true);
    expect(row(evaluation, 'roads').traveller).toBe('—');
  });

  it('says Not checked on the four checkable rows when no source check was stored', () => {
    const evaluation = evaluate({ sources: null });

    for (const factor of ['weather', 'roads', 'night', 'duration']) {
      expect(row(evaluation, factor).sources).toEqual(['Not checked.']);
    }
    for (const factor of ['sleep', 'physical', 'mental', 'coverage']) {
      expect(row(evaluation, factor).sources).toBeNull();
    }
    expect(evaluation.checkedAt).toBeNull();
  });
});

describe('where the sources disagree with the Traveller', () => {
  it('flags a source that reports worse weather than declared, and not the same weather', () => {
    const snowing = result({
      weather: {
        start: { ok: true, detail: 'Light snow', condition: 'snow', description: 'Light snow', temperatureC: -3.4 },
        destination: { ok: true, detail: 'Sunny', condition: 'clear' },
      },
    });

    const worse = row(evaluate({ sources: { checkedAt: CHECKED_AT, result: snowing } }), 'weather');
    expect(worse.flag).toBe('Sources report worse');
    expect(worse.sources?.[0]).toBe('Calgary, AB, Canada: Light snow, -3 °C');

    const agrees = row(
      evaluate({
        answers: { ...ANSWERS, declaredWeather: 'snow' },
        sources: { checkedAt: CHECKED_AT, result: snowing },
      }),
      'weather',
    );
    expect(agrees.flag).toBeNull();
  });

  it('flags events near the Route when the Traveller said the roads were dry', () => {
    const events = result({
      roads: {
        feeds: [{ source: 'road_alberta', ok: true, detail: '1 near the Route' }],
        events: [
          { source: 'road_alberta', road: 'Hwy 1', description: 'Collision', distanceKm: 4.2 },
        ],
      },
    });

    const dry = row(evaluate({ sources: { checkedAt: CHECKED_AT, result: events } }), 'roads');
    expect(dry.flag).toBe('Events reported near the Route');
    expect(dry.sources).toEqual(['511 Alberta, Hwy 1: Collision (4.2 km from the Route)']);

    const wet = row(
      evaluate({
        answers: { ...ANSWERS, declaredRoad: 'wet' },
        sources: { checkedAt: CHECKED_AT, result: events },
      }),
      'roads',
    );
    expect(wet.flag).toBeNull();
  });

  it('says so when no Road Conditions source is configured, and when it reported nothing', () => {
    expect(row(evaluate(), 'roads').sources).toEqual(['No Road Conditions source is configured.']);

    const quiet = result({
      roads: { feeds: [{ source: 'road_bc', ok: true, detail: '0 near the Route' }], events: [] },
    });
    expect(row(evaluate({ sources: { checkedAt: CHECKED_AT, result: quiet } }), 'roads').sources).toEqual([
      'No events reported within 25 km of the Route.',
    ]);
  });

  it('flags a departure before sunrise that the Traveller said was not in the dark', () => {
    const dark = evaluate({
      departure: new Date('2026-07-15T10:00:00.000Z'),
      arrival: new Date('2026-07-15T14:00:00.000Z'),
    });

    const night = row(dark, 'night');
    expect(night.flag).toBe('Sources disagree');
    expect(night.sources).toContain('Departure 04:00 and arrival 08:00 are partly in the dark.');

    const unsure = row(
      evaluate({
        answers: { ...ANSWERS, nightTravel: 'unsure' },
        departure: new Date('2026-07-15T10:00:00.000Z'),
        arrival: new Date('2026-07-15T14:00:00.000Z'),
      }),
      'night',
    );
    expect(unsure.flag).toBeNull();
  });

  it('flags a declared Journey shorter than the drive Google estimates', () => {
    const short = evaluate({ arrival: new Date(DEPARTURE.getTime() + 60 * 60_000) });

    const duration = row(short, 'duration');
    expect(duration.flag).toBe('Shorter than the drive');
    expect(duration.sources).toEqual(['Google estimates 1 h 25 min of driving (127 km).']);

    expect(row(evaluate(), 'duration').flag).toBeNull();
  });

  it('shows a place Google could not find instead of a weather line', () => {
    const lost = result({
      places: {
        start: { ok: false, detail: 'Google found no place called "Nowhere" in Canada.', query: 'Nowhere' },
        destination: { ok: true, detail: 'Banff, AB, Canada', query: 'Banff', address: 'Banff, AB, Canada' },
      },
      weather: {
        start: { ok: false, detail: 'Skipped: the place was not found.' },
        destination: { ok: true, detail: 'Sunny', condition: 'clear', description: 'Sunny' },
      },
    });

    const weather = row(evaluate({ sources: { checkedAt: CHECKED_AT, result: lost } }), 'weather');
    expect(weather.sources).toEqual([
      'Nowhere: Google found no place called "Nowhere" in Canada.',
      'Banff, AB, Canada: Sunny',
    ]);
  });
});
