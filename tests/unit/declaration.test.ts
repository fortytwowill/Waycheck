import { describe, expect, it } from 'vitest';

import { DECLARATION_STEPS, answerStep, firstUnansweredStep } from '@/server/domain/declaration';
import type { DeclaredSoFar } from '@/server/domain/declaration';
import type { RouteOption } from '@/server/domain/route';

/**
 * card:
 *   protects: the declaration question order, the validation of every answer,
 *     the Route choice that sets the arrival (`docs/adr/0014`), and the hands-free
 *     block that keeps a Journey from starting
 *   fails_when: a step accepts an out-of-range answer, the order drifts from
 *     docs/BACKEND.md, a Route number sets the wrong arrival, hands-free NO stops
 *     blocking, or a step mutates the values declared so far
 *   no_claim: does not touch the database, the strike count or the idle timer;
 *     those live in the inbound handler in child 2
 */

const ZONE = 'America/Edmonton';
// 10:00 MST. November is past the daylight-saving change, so the offset is -7.
const NOW = new Date('2026-07-15T16:00:00.000Z');

function ctx(declared: DeclaredSoFar = {}, routes?: readonly RouteOption[]) {
  return { now: NOW, zone: ZONE, declared, routes };
}

function route(description: string, estimatedDurationSec: number): RouteOption {
  return {
    description,
    durationSec: estimatedDurationSec,
    distanceKm: 100,
    estimatedDurationSec,
    polyline: null,
  };
}

describe('question order', () => {
  it('matches docs/BACKEND.md and holds the twelve steps', () => {
    expect(DECLARATION_STEPS).toEqual([
      'start_point',
      'destination',
      'departure',
      'route',
      'hours_slept',
      'physical_condition',
      'mental_condition',
      'weather',
      'road_conditions',
      'night_travel',
      'phone_coverage',
      'hands_free',
    ]);
  });
});

describe('start_point and destination', () => {
  it('accepts a place and moves to the next step', () => {
    const outcome = answerStep('start_point', 'Calgary', ctx());
    expect(outcome).toEqual({
      kind: 'accepted',
      declared: { startPoint: 'Calgary' },
      nextStep: 'destination',
    });
  });

  it('trims surrounding whitespace before storing', () => {
    const outcome = answerStep('start_point', '  Calgary  ', ctx());
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.startPoint).toBe('Calgary');
  });

  it('refuses a single character', () => {
    expect(answerStep('start_point', 'C', ctx()).kind).toBe('invalid');
  });

  it('refuses over 100 characters', () => {
    expect(answerStep('destination', 'x'.repeat(101), ctx()).kind).toBe('invalid');
  });

  it('accepts exactly 2 and exactly 100 characters', () => {
    expect(answerStep('destination', 'Ab', ctx()).kind).toBe('accepted');
    expect(answerStep('destination', 'x'.repeat(100), ctx()).kind).toBe('accepted');
  });

  it('carries the start point forward when answering the destination', () => {
    const outcome = answerStep('destination', 'Red Deer', ctx({ startPoint: 'Calgary' }));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared).toEqual({ startPoint: 'Calgary', destination: 'Red Deer' });
    expect(outcome.nextStep).toBe('departure');
  });
});

describe('departure', () => {
  it('accepts a lenient time and stores an instant', () => {
    const outcome = answerStep('departure', '3pm', ctx({ startPoint: 'A', destination: 'B' }));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.departure?.toISOString()).toBe('2026-07-15T21:00:00.000Z');
    expect(outcome.nextStep).toBe('route');
  });

  it('refuses a bare hour', () => {
    expect(answerStep('departure', '3', ctx()).kind).toBe('invalid');
  });

  it('refuses a departure well in the past', () => {
    const outcome = answerStep('departure', '09:00', ctx());
    expect(outcome.kind).toBe('invalid');
  });

  it('allows a departure inside the past tolerance', () => {
    expect(answerStep('departure', '09:50', ctx()).kind).toBe('accepted');
  });
});

describe('route', () => {
  const declared: DeclaredSoFar = {
    startPoint: 'Calgary',
    destination: 'Red Deer',
    departure: new Date('2026-07-15T20:30:00.000Z'),
  };
  // Estimated Durations of 3 h and 3 h 30 min: arrivals of 17:30 and 18:00 from a 14:30 departure.
  const routes = [route('Test Route A', 10800), route('Test Route B', 12600)];

  it('sets the arrival from the chosen Route and moves to the sleep question', () => {
    const outcome = answerStep('route', '2', ctx(declared, routes));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.routeChoice).toBe(2);
    expect(outcome.declared.arrival?.toISOString()).toBe('2026-07-16T00:00:00.000Z');
    expect(outcome.nextStep).toBe('hours_slept');
  });

  it('reads the first Route as number 1', () => {
    const outcome = answerStep('route', '1', ctx(declared, routes));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.arrival?.toISOString()).toBe('2026-07-15T23:30:00.000Z');
  });

  it('refuses a number that names no offered Route', () => {
    expect(answerStep('route', '3', ctx(declared, routes)).kind).toBe('invalid');
    expect(answerStep('route', '0', ctx(declared, routes)).kind).toBe('invalid');
  });

  it('refuses every answer when no Route was offered', () => {
    expect(answerStep('route', '1', ctx(declared)).kind).toBe('invalid');
    expect(answerStep('route', '1', ctx(declared, [])).kind).toBe('invalid');
  });
});

describe('hands_free', () => {
  const declared: DeclaredSoFar = {
    startPoint: 'Calgary',
    destination: 'Red Deer',
    departure: new Date('2026-07-15T20:30:00.000Z'),
    arrival: new Date('2026-07-16T00:00:00.000Z'),
  };

  it('completes the declaration on YES', () => {
    const outcome = answerStep('hands_free', 'YES', ctx(declared));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.handsFree).toBe(true);
    expect(outcome.nextStep).toBeNull();
  });

  it('accepts the short form Y', () => {
    const outcome = answerStep('hands_free', 'y', ctx(declared));
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.declared.handsFree).toBe(true);
  });

  it('blocks the Journey on NO', () => {
    expect(answerStep('hands_free', 'NO', ctx(declared))).toEqual({
      kind: 'blocked',
      reason: 'no_hands_free',
    });
  });

  it('refuses anything that is not yes or no', () => {
    expect(answerStep('hands_free', 'maybe', ctx(declared)).kind).toBe('invalid');
  });
});

describe('immutability', () => {
  it('never mutates the values declared so far', () => {
    const declared: DeclaredSoFar = { startPoint: 'Calgary' };
    const frozen = Object.freeze({ ...declared });

    const outcome = answerStep('destination', 'Red Deer', ctx(frozen));

    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(frozen).toEqual({ startPoint: 'Calgary' });
    expect(outcome.declared).not.toBe(frozen);
  });
});

describe('invalid answers carry a hint', () => {
  it('returns copy the handler can send without writing its own', () => {
    const outcome = answerStep('departure', 'nonsense', ctx());
    if (outcome.kind !== 'invalid') throw new Error('expected invalid');
    expect(outcome.hint.length).toBeGreaterThan(0);
    expect(outcome.hint).toContain('What time are you leaving today?');
  });
});

describe('the Risk Score questions', () => {
  function accepted(step: Parameters<typeof answerStep>[0], answer: string) {
    const outcome = answerStep(step, answer, ctx());
    if (outcome.kind !== 'accepted') throw new Error(`expected "${answer}" accepted`);
    return outcome.declared;
  }

  it.each([
    ['7.5', 450],
    ['6h', 360],
    ['4,5', 270],
    ['0', 0],
  ])('reads %s hours slept as %i minutes', (answer, minutes) => {
    expect(accepted('hours_slept', answer).minutesSlept).toBe(minutes);
  });

  it.each(['25', 'abc', ''])('refuses "%s" hours slept', (answer) => {
    expect(answerStep('hours_slept', answer, ctx()).kind).toBe('invalid');
  });

  it('accepts 1 to 3 for both conditions and refuses 4', () => {
    expect(accepted('physical_condition', '2').physicalCondition).toBe(2);
    expect(accepted('mental_condition', '3').mentalCondition).toBe(3);
    expect(answerStep('physical_condition', '4', ctx()).kind).toBe('invalid');
    expect(answerStep('mental_condition', '0', ctx()).kind).toBe('invalid');
  });

  it('maps weather replies 1 to 7 and refuses 8', () => {
    const ice = accepted('weather', '5');
    expect(ice.declaredWeather).toBe('ice');
    expect(ice.declaredWeatherNote).toBeUndefined();
    expect(accepted('weather', '1').declaredWeather).toBe('clear');
    expect(answerStep('weather', '8', ctx()).kind).toBe('invalid');
  });

  it('takes words after weather reply 7 as the note, and refuses 7 alone', () => {
    const other = accepted('weather', '7 smoke from fires');
    expect(other.declaredWeather).toBe('other');
    expect(other.declaredWeatherNote).toBe('smoke from fires');
    expect(answerStep('weather', '7', ctx()).kind).toBe('invalid');
    expect(answerStep('weather', '7 x', ctx()).kind).toBe('invalid');
  });

  it('cuts a long note rather than refusing it', () => {
    expect(accepted('weather', `7 ${'a'.repeat(300)}`).declaredWeatherNote).toHaveLength(120);
  });

  it('maps road replies 1 to 6, takes words after 6, and refuses 7', () => {
    expect(accepted('road_conditions', '3').declaredRoad).toBe('snow');
    const other = accepted('road_conditions', '6 gravel');
    expect(other.declaredRoad).toBe('other');
    expect(other.declaredRoadNote).toBe('gravel');
    expect(answerStep('road_conditions', '6', ctx()).kind).toBe('invalid');
    expect(answerStep('road_conditions', '7', ctx()).kind).toBe('invalid');
  });

  it('reads driving in the dark as yes, no or unsure and refuses anything else', () => {
    expect(accepted('night_travel', 'not sure').nightTravel).toBe('unsure');
    expect(accepted('night_travel', 'no').nightTravel).toBe('no');
    expect(answerStep('night_travel', 'perhaps', ctx()).kind).toBe('invalid');
  });

  it('names the first step still unanswered, whichever it is', () => {
    const answered: DeclaredSoFar = {
      startPoint: 'Calgary',
      destination: 'Red Deer',
      departure: NOW,
      routeChoice: 1,
      arrival: NOW,
      minutesSlept: 420,
      physicalCondition: 1,
      mentalCondition: 1,
      declaredWeather: 'clear',
      declaredRoad: 'dry',
      nightTravel: 'no',
      phoneCoverage: 'yes',
      handsFree: true,
    };
    expect(firstUnansweredStep(answered)).toBeNull();
    expect(firstUnansweredStep({ ...answered, routeChoice: undefined })).toBe('route');
    expect(firstUnansweredStep({ ...answered, declaredRoad: undefined })).toBe('road_conditions');
    expect(firstUnansweredStep({ ...answered, nightTravel: undefined, handsFree: undefined })).toBe(
      'night_travel',
    );
    expect(firstUnansweredStep({})).toBe('start_point');
    // Zero hours slept is an answer, not a missing one.
    expect(firstUnansweredStep({ ...answered, minutesSlept: 0 })).toBeNull();
  });

  it('reads coverage as yes, no or unsure and refuses anything else', () => {
    expect(accepted('phone_coverage', 'not sure').phoneCoverage).toBe('unsure');
    expect(accepted('phone_coverage', "don't know").phoneCoverage).toBe('unsure');
    // iPhones type a curly apostrophe
    expect(accepted('phone_coverage', 'Don\u2019t know').phoneCoverage).toBe('unsure');
    expect(accepted('phone_coverage', 'n').phoneCoverage).toBe('no');
    expect(accepted('phone_coverage', 'YES').phoneCoverage).toBe('yes');
    expect(answerStep('phone_coverage', 'perhaps', ctx()).kind).toBe('invalid');
  });
});
