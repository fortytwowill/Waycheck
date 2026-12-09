import { describe, expect, it } from 'vitest';

import { INCIDENT_TYPES, parseIncidentType } from '@/server/domain/incident';

/**
 * card:
 *   protects: a Traveller's reply names the kind of Incident by its number, and a
 *     reply that names none is not mistaken for one
 *   fails_when: a number outside 1 to 5 is read as a kind, or the words alone
 *     are taken for a kind
 *   no_claim: does not cover what happens to the Incident once it has a kind
 */
describe('parseIncidentType', () => {
  it('maps each number to its kind, in the order the Traveller is asked', () => {
    expect(INCIDENT_TYPES.map((_, index) => parseIncidentType(String(index + 1)))).toEqual([
      'breakdown',
      'road_closure',
      'accident',
      'weather_change',
      'other',
    ]);
  });

  it('reads a number followed by a note as that kind', () => {
    expect(parseIncidentType('3 hit a deer')).toBe('accident');
  });

  it('refuses a number outside the list, and words without a number', () => {
    expect(parseIncidentType('6')).toBeUndefined();
    expect(parseIncidentType('0')).toBeUndefined();
    expect(parseIncidentType('accident')).toBeUndefined();
  });
});
