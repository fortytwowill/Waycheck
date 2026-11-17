import { describe, expect, it } from 'vitest';

import { RISK_SCORE_MAX } from '@/server/config';
import {
  COVERAGE_POINTS,
  NIGHT_POINTS,
  riskBand,
  riskBreakdown,
  riskScore,
  ROAD_POINTS,
  WEATHER_POINTS,
  type RiskAnswers,
} from '@/server/domain/risk-score';

/**
 * card:
 *   protects: the Risk Score arithmetic (`docs/adr/0011`). Each answer's weight,
 *     the sleep and duration boundaries, and the rule that only the Traveller's
 *     answers score
 *   fails_when: an answer stops scoring or scores another weight, a boundary
 *     moves by a minute, or the worst answers no longer reach the maximum
 *   no_claim: says nothing about where the answers come from, what an outside
 *     source reported, or what a score triggers
 */

const HOUR = 3_600_000;

/** Every answer at zero: the baseline each case changes one answer of. */
const SAFE: RiskAnswers = {
  minutesSlept: 480,
  physicalCondition: 1,
  mentalCondition: 1,
  declaredWeather: 'clear',
  declaredRoad: 'dry',
  nightTravel: 'no',
  phoneCoverage: 'yes',
  durationMs: HOUR,
};

describe('riskScore', () => {
  it('scores a rested, clear, dry, daylight, covered, short Journey as zero', () => {
    expect(riskScore(SAFE)).toBe(0);
  });

  it.each(Object.entries(WEATHER_POINTS))('weather %s scores %i', (declaredWeather, points) => {
    expect(riskScore({ ...SAFE, declaredWeather: declaredWeather as keyof typeof WEATHER_POINTS })).toBe(points);
  });

  it.each(Object.entries(ROAD_POINTS))('roads %s score %i', (declaredRoad, points) => {
    expect(riskScore({ ...SAFE, declaredRoad: declaredRoad as keyof typeof ROAD_POINTS })).toBe(points);
  });

  it.each(Object.entries(NIGHT_POINTS))('driving in the dark: %s scores %i', (nightTravel, points) => {
    expect(riskScore({ ...SAFE, nightTravel: nightTravel as keyof typeof NIGHT_POINTS })).toBe(points);
  });

  it.each(Object.entries(COVERAGE_POINTS))('phone coverage %s scores %i', (phoneCoverage, points) => {
    expect(riskScore({ ...SAFE, phoneCoverage: phoneCoverage as keyof typeof COVERAGE_POINTS })).toBe(points);
  });

  it.each([
    [1, 0],
    [2, 1],
    [3, 2],
  ])('condition answer %i scores %i, physical and mental alike', (answer, points) => {
    expect(riskScore({ ...SAFE, physicalCondition: answer })).toBe(points);
    expect(riskScore({ ...SAFE, mentalCondition: answer })).toBe(points);
  });

  it.each([
    [360, 0],
    [359, 1],
    [240, 1],
    [239, 2],
    [0, 2],
  ])('scores %i minutes of sleep as %i', (minutesSlept, points) => {
    expect(riskScore({ ...SAFE, minutesSlept })).toBe(points);
  });

  it('adds a point only past four hours', () => {
    expect(riskScore({ ...SAFE, durationMs: 4 * HOUR })).toBe(0);
    expect(riskScore({ ...SAFE, durationMs: 4 * HOUR + 60_000 })).toBe(1);
  });

  it('reaches the maximum on the worst answers', () => {
    expect(
      riskScore({
        minutesSlept: 0,
        physicalCondition: 3,
        mentalCondition: 3,
        declaredWeather: 'ice',
        declaredRoad: 'ice',
        nightTravel: 'yes',
        phoneCoverage: 'no',
        durationMs: 5 * HOUR,
      }),
    ).toBe(RISK_SCORE_MAX);
  });

  it('breaks the score down by factor, summing to the score', () => {
    const answers: RiskAnswers = { ...SAFE, minutesSlept: 200, declaredRoad: 'snow', nightTravel: 'unsure' };
    expect(riskBreakdown(answers)).toEqual({
      sleep: 2,
      physical: 0,
      mental: 0,
      weather: 0,
      roads: 2,
      night: 1,
      coverage: 0,
      duration: 0,
    });
    expect(riskScore(answers)).toBe(5);
  });
});

describe('riskBand', () => {
  it('is low, near, near, above for 1 to 4 against a threshold of 3', () => {
    expect([1, 2, 3, 4].map((score) => riskBand(score, 3))).toEqual(['low', 'near', 'near', 'above']);
  });
});
