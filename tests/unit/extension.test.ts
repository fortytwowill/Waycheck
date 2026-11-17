import { describe, expect, it } from 'vitest';

import { assessExtension, parseExtensionTime } from '@/server/domain/extension';

const ZONE = 'America/Edmonton';
const NOW = new Date('2026-07-15T18:00:00.000Z'); // 12:00 MDT
const STARTED = new Date('2026-07-15T15:00:00.000Z'); // 09:00 MDT
const CURRENT_DUE = new Date('2026-07-15T21:00:00.000Z'); // 15:00 MDT

const parse = (text: string) =>
  parseExtensionTime({ text, now: NOW, zone: ZONE, startedAt: STARTED, currentDue: CURRENT_DUE });

describe('parseExtensionTime', () => {
  // protects: a Monitor's typo can never shorten monitoring or stand in for the current time
  // fails_when: an equal or earlier time is accepted, or a library code leaks out unmapped
  // no_claim: does not cover the wording shown to the Monitor
  it.each([
    ['16:00', 'ok'],
    ['15:00', 'not_later'],
    ['14:00', 'not_later'],
    ['soon', 'unparseable'],
    ['23:30', 'too_long'],
  ])('reads %s as %s', (text, expected) => {
    const result = parse(text);
    expect(result.ok ? 'ok' : result.error.code).toBe(expected);
  });

  // protects: a time between now and the old due time is refused even after the old time has passed
  // fails_when: only the old due time is the floor, so an extension into the past is accepted
  // no_claim: does not cover the late-start case
  it('refuses a time before now when the Traveller is already late', () => {
    const result = parseExtensionTime({
      text: '15:30',
      now: new Date('2026-07-15T22:00:00.000Z'), // 16:00 MDT, an hour after the due time
      zone: ZONE,
      startedAt: STARTED,
      currentDue: CURRENT_DUE,
    });
    expect(!result.ok && result.error.code).toBe('not_later');
  });
});

describe('assessExtension', () => {
  // Snow (2) + snowy road (2) = 4 points before the Journey length counts.
  const four = {
    minutesSlept: 480,
    physicalCondition: 1,
    mentalCondition: 1,
    declaredWeather: 'snow',
    declaredRoad: 'snow',
    nightTravel: 'no',
    phoneCoverage: 'yes',
  } as const;
  // Unsure coverage adds one more: 5 points before the Journey length counts.
  const five = { ...four, phoneCoverage: 'unsure' } as const;
  const start = new Date('2026-07-15T15:00:00.000Z');
  const hours = (h: number): Date => new Date(start.getTime() + h * 3_600_000);

  // protects: Approval is needed exactly when an extension takes the score above the threshold
  // fails_when: the long-Journey point is not re-scored, or a score that did not rise asks again
  // no_claim: does not cover who the Approver is
  it.each([
    ['5 extended past 4 h crosses to 6', five, 5, 4.5, 6, true],
    ['6 stays 6 so nothing new to approve', five, 6, 4.5, 6, false],
    ['4 reaches 5, which is not above 5', four, 4, 4.5, 5, false],
  ])('%s', (_name, answers, riskBefore, newHours, riskAfter, approvalRequired) => {
    expect(
      assessExtension({ riskBefore, answers, startedAt: start, newArrival: hours(newHours), threshold: 5 }),
    ).toEqual({ riskAfter, approvalRequired });
  });

  // protects: a Journey whose score cannot be computed never blocks monitoring on Approval
  // fails_when: null answers throw or force Approval
  // no_claim: does not cover the missing-answer wording
  it('never needs Approval when the answers are missing', () => {
    expect(
      assessExtension({ riskBefore: null, answers: null, startedAt: start, newArrival: hours(5), threshold: 5 }),
    ).toEqual({ riskAfter: null, approvalRequired: false });
  });
});
