import { describe, expect, it } from 'vitest';

import {
  classifyGeocodeResponse,
  classifyIbiResponse,
  classifyOpen511Response,
  classifySunResponse,
  classifyWeatherResponse,
} from '@/server/sources/probes';

/**
 * card:
 *   protects: how the Settings "Test" button reads each outside service's
 *     answer, on response shapes recorded from the real services on 2026-11-07
 *   fails_when: a refused key reads as working (Google answers HTTP 200 for a
 *     bad key), or a working answer reads as refused
 *   no_claim: makes no network call; says nothing about whether a service is up today
 */

describe('511 Alberta, Saskatchewan and Manitoba (one vendor API)', () => {
  it('reads HTTP 400 Invalid Key as a refused key', () => {
    expect(
      classifyIbiResponse(400, '<Error><Message>Invalid Key</Message></Error>'),
    ).toEqual({ ok: false, detail: 'The key was refused.' });
  });

  it('reads a JSON array as working', () => {
    expect(classifyIbiResponse(200, '[]')).toEqual({
      ok: true,
      detail: 'Answered with 0 current events.',
    });
  });

  it('does not call an unexpected 200 working', () => {
    expect(classifyIbiResponse(200, '<html>maintenance</html>').ok).toBe(false);
  });
});

describe('Google', () => {
  it('reads a REQUEST_DENIED body as refused even though the HTTP status was 200', () => {
    expect(
      classifyGeocodeResponse({
        status: 'REQUEST_DENIED',
        error_message: 'The provided API key is invalid.',
      }),
    ).toEqual({ ok: false, detail: 'Geocoding refused: The provided API key is invalid.' });
  });

  it('reads status OK as working', () => {
    expect(classifyGeocodeResponse({ status: 'OK' }).ok).toBe(true);
  });

  it('reads a weather 403 as refused and quotes the reason', () => {
    expect(classifyWeatherResponse(403, { error: { message: 'API not enabled' } })).toEqual({
      ok: false,
      detail: 'Weather refused: API not enabled',
    });
  });

  it('reads a weather condition as working', () => {
    expect(
      classifyWeatherResponse(200, { weatherCondition: { description: { text: 'Sunny' } } }),
    ).toEqual({ ok: true, detail: 'Weather works (Sunny).' });
  });
});

describe('DriveBC and sunrise-sunset.org', () => {
  it('reads an events list as DriveBC working', () => {
    expect(classifyOpen511Response(200, { events: [] }).ok).toBe(true);
  });

  it('shows sunrise and sunset in the Company zone', () => {
    expect(
      classifySunResponse(
        {
          status: 'OK',
          results: { sunrise: '2026-11-07T14:39:38+00:00', sunset: '2026-11-08T00:00:19+00:00' },
        },
        'UTC',
      ),
    ).toEqual({ ok: true, detail: 'Calgary today: sunrise 14:39, sunset 00:00.' });
  });
});
