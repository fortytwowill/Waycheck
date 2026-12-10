import { describe, expect, it } from 'vitest';

import { estimatedDurationSec } from '@/server/domain/route';
import {
  distanceToSegmentKm,
  googleWeatherCondition,
  isInTheDark,
  SourceCheckResultSchema,
  type LatLng,
} from '@/server/domain/source-check';
import { checkSources, parseCurrentWeather, parseIbiEvents, parseOpen511Events, parseSun } from '@/server/sources/check';
import { offerRoutes, parseGeocode, parseRoutes } from '@/server/sources/routes';

/**
 * card:
 *   protects: how a declared Journey's outside sources are read (`docs/adr/0011`)
 *     and the Routes the Traveller chooses from (`docs/adr/0014`): the straight-line
 *     corridor that decides which road events count, Google's weather types, the
 *     daylight boundary, each source's response shape recorded from its public
 *     documentation, and the offer's failures left as recorded outcomes
 *   fails_when: an event off the Route is kept or one on it dropped, a boundary
 *     moves by a millisecond, a refused key or an unreachable host reads as an
 *     answer, a failed source stops the others being recorded, a key reaches the
 *     stored result, or the Routes are offered without a key
 *   no_claim: makes no network call; says nothing about whether any service is up
 *     today or whether the field names of Saskatchewan and Manitoba match Alberta's
 */

const CALGARY: LatLng = { lat: 51.0447, lng: -114.0719 };
const BANFF: LatLng = { lat: 51.1784, lng: -115.5708 };
const PATH: readonly LatLng[] = [CALGARY, BANFF];

describe('distanceToSegmentKm', () => {
  it('counts Canmore as on the Calgary to Banff Route and Red Deer as not', () => {
    expect(distanceToSegmentKm({ lat: 51.0891, lng: -115.3441 }, CALGARY, BANFF)).toBeLessThan(25);
    expect(distanceToSegmentKm({ lat: 52.2681, lng: -113.8112 }, CALGARY, BANFF)).toBeGreaterThan(25);
  });

  it('measures a point past one end to that end, not to the line beyond it', () => {
    const beyond = { lat: CALGARY.lat, lng: CALGARY.lng + 1 };
    // Nearest to the Calgary end: one degree of longitude at 51 degrees north.
    expect(distanceToSegmentKm(beyond, CALGARY, BANFF)).toBeCloseTo(69.9, 0);
  });

  it('measures a zero-length segment to its one point', () => {
    expect(distanceToSegmentKm({ lat: 51.0447, lng: -114.0719 }, CALGARY, CALGARY)).toBe(0);
    expect(distanceToSegmentKm({ lat: 51.1347, lng: -114.0719 }, CALGARY, CALGARY)).toBeCloseTo(10, 0);
  });
});

describe('googleWeatherCondition', () => {
  it.each([
    ['LIGHT_SNOW', 'snow'],
    ['HAIL', 'ice'],
    ['RAIN_AND_SNOW', 'ice'],
    ['CLOUDY', 'clear'],
    ['WINDY', 'wind'],
    ['THUNDERSTORM', 'rain'],
    ['NEW_TYPE', 'other'],
    ['TYPE_UNSPECIFIED', 'other'],
    ['constructor', 'other'],
  ])('reads %s as %s', (type, condition) => {
    expect(googleWeatherCondition(type)).toBe(condition);
  });
});

describe('isInTheDark', () => {
  const sunrise = new Date('2026-07-15T11:30:00.000Z');
  const sunset = new Date('2026-07-16T04:00:00.000Z');
  const noon = new Date('2026-07-15T18:00:00.000Z');
  const times = {
    departure: noon,
    arrival: noon,
    startSunrise: sunrise,
    startSunset: sunset,
    destinationSunrise: sunrise,
    destinationSunset: sunset,
  };
  const msBefore = (at: Date) => new Date(at.getTime() - 1);
  const msAfter = (at: Date) => new Date(at.getTime() + 1);

  it('is daylight inside the window and exactly at sunrise or sunset', () => {
    expect(isInTheDark(times)).toBe(false);
    expect(isInTheDark({ ...times, departure: sunrise })).toBe(false);
    expect(isInTheDark({ ...times, departure: sunset })).toBe(false);
    expect(isInTheDark({ ...times, arrival: sunrise })).toBe(false);
    expect(isInTheDark({ ...times, arrival: sunset })).toBe(false);
  });

  it('is dark one millisecond outside the window at either end', () => {
    expect(isInTheDark({ ...times, departure: msBefore(sunrise) })).toBe(true);
    expect(isInTheDark({ ...times, departure: msAfter(sunset) })).toBe(true);
    expect(isInTheDark({ ...times, arrival: msBefore(sunrise) })).toBe(true);
    expect(isInTheDark({ ...times, arrival: msAfter(sunset) })).toBe(true);
  });
});

describe('Google Routes responses', () => {
  it('reads the route duration, which may carry decimals, the distance, and the Estimated Duration', () => {
    expect(parseRoutes(200, { routes: [{ duration: '5100s', distanceMeters: 127000 }] })).toEqual({
      ok: true,
      routes: [
        {
          description: 'Route 1',
          durationSec: 5100,
          distanceKm: 127,
          estimatedDurationSec: estimatedDurationSec(5100),
          polyline: null,
        },
      ],
    });
    expect(parseRoutes(200, { routes: [{ duration: '3.5s', distanceMeters: 40 }] })).toMatchObject({
      ok: true,
      routes: [{ durationSec: 4 }],
    });
  });

  it('keeps the description and the encoded polyline when Google gives them', () => {
    expect(
      parseRoutes(200, {
        routes: [{ duration: '4620s', distanceMeters: 130000, description: 'Hwy 2', polyline: { encodedPolyline: '_p~iF' } }],
      }),
    ).toMatchObject({ ok: true, routes: [{ description: 'Hwy 2', polyline: '_p~iF' }] });
  });

  it('offers at most MAX_ROUTE_OPTIONS Routes', () => {
    const four = [1, 2, 3, 4].map((n) => ({ duration: `${String(n * 1000)}s`, distanceMeters: 1000 }));
    const result = parseRoutes(200, { routes: four });
    expect(result.ok && result.routes).toHaveLength(3);
  });

  it('says so when Google finds no route, and quotes a refusal', () => {
    expect(parseRoutes(200, { routes: [] })).toEqual({ ok: false, detail: 'Google found no driving route.' });
    expect(parseRoutes(403, { error: { message: 'API not enabled' } })).toEqual({
      ok: false,
      detail: 'Routes refused: API not enabled',
    });
    expect(parseRoutes(500, {})).toEqual({ ok: false, detail: 'Routes refused: HTTP 500' });
  });

  it('reads a found place, a place Google cannot find, and a refused key', () => {
    expect(
      parseGeocode(
        {
          status: 'OK',
          results: [
            { formatted_address: 'Banff, AB, Canada', geometry: { location: { lat: 51.1784, lng: -115.5708 } } },
          ],
        },
        'Banff',
      ),
    ).toEqual({
      ok: true,
      detail: 'Banff, AB, Canada',
      query: 'Banff',
      address: 'Banff, AB, Canada',
      lat: 51.1784,
      lng: -115.5708,
    });
    expect(parseGeocode({ status: 'ZERO_RESULTS', results: [] }, 'Nowhere')).toEqual({
      ok: false,
      query: 'Nowhere',
      detail: 'Google found no place called "Nowhere" in Canada.',
    });
    expect(
      parseGeocode({ status: 'REQUEST_DENIED', error_message: 'The provided API key is invalid.' }, 'Banff')
        .detail,
    ).toBe('Geocoding refused: The provided API key is invalid.');
  });

  it('never calls a place found without coordinates found', () => {
    expect(parseGeocode({ status: 'OK', results: [{ formatted_address: 'Banff' }] }, 'Banff').ok).toBe(false);
  });

  it('reads current weather, keeping only a Celsius temperature', () => {
    const snow = { weatherCondition: { type: 'LIGHT_SNOW', description: { text: 'Light snow' } } };

    expect(parseCurrentWeather(200, { ...snow, temperature: { degrees: -3.4, unit: 'CELSIUS' } })).toEqual({
      ok: true,
      detail: 'Light snow',
      condition: 'snow',
      description: 'Light snow',
      temperatureC: -3.4,
    });
    expect(
      parseCurrentWeather(200, { ...snow, temperature: { degrees: 26, unit: 'FAHRENHEIT' } }).temperatureC,
    ).toBeUndefined();
    expect(parseCurrentWeather(403, { error: { message: 'API not enabled' } }).detail).toBe(
      'Weather refused: API not enabled',
    );
  });
});

describe('sunrise-sunset.org', () => {
  it('reads sunrise and sunset, and names what it answered otherwise', () => {
    expect(
      parseSun({ status: 'OK', results: { sunrise: '2026-07-15T11:30:00+00:00', sunset: '2026-07-16T04:00:00+00:00' } }),
    ).toEqual({
      ok: true,
      detail: '',
      sunrise: '2026-07-15T11:30:00+00:00',
      sunset: '2026-07-16T04:00:00+00:00',
    });
    expect(parseSun({ status: 'INVALID_DATE' }).detail).toBe('sunrise-sunset.org answered INVALID_DATE.');
    expect(parseSun(undefined).detail).toBe('sunrise-sunset.org answered nothing readable.');
  });
});

describe('511 Alberta (one vendor API with Saskatchewan and Manitoba)', () => {
  // Field names from the 511 Alberta developer documentation. The Calgary parade
  // is the documented sample event.
  const parade = {
    ID: 'AB-1',
    Organization: 'Alberta',
    RoadwayName: '8 Ave SW',
    DirectionOfTravel: 'All Directions',
    Description: 'Parade: road closed downtown Calgary',
    EventType: 'specialEvents',
    IsFullClosure: true,
    Latitude: 51.0255,
    Longitude: -114.0866,
  };
  const redDeer = { ...parade, ID: 'AB-2', RoadwayName: 'Gaetz Ave', Latitude: 52.2681, Longitude: -113.8112 };
  const noPosition = { ID: 'AB-3', RoadwayName: 'Hwy 2', Description: 'No coordinates' };

  it('keeps an event on the Route and drops one beyond it, skipping an item with no position', () => {
    const { feed, events } = parseIbiEvents(200, JSON.stringify([parade, redDeer, noPosition]), 'road_alberta', PATH);

    expect(feed).toEqual({ source: 'road_alberta', ok: true, detail: '1 near the Route' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'road_alberta',
      road: '8 Ave SW',
      description: 'Parade: road closed downtown Calgary',
    });
  });

  it('falls back to the event type when there is no description', () => {
    const { events } = parseIbiEvents(
      200,
      JSON.stringify([{ ...parade, Description: undefined }]),
      'road_alberta',
      PATH,
    );
    expect(events[0]?.description).toBe('specialEvents');
  });

  it('reads a refused key and any other non-answer as a failed feed with no events', () => {
    expect(parseIbiEvents(400, '<Error><Message>Invalid Key</Message></Error>', 'road_alberta', PATH)).toEqual({
      feed: { source: 'road_alberta', ok: false, detail: 'The key was refused.' },
      events: [],
    });
    expect(parseIbiEvents(200, '<html>maintenance</html>', 'road_manitoba', PATH).feed).toEqual({
      source: 'road_manitoba',
      ok: false,
      detail: 'Answered HTTP 200.',
    });
  });
});

describe('DriveBC (Open511)', () => {
  it('drops the recorded Kitwanga road event, far from a Calgary to Banff Route', () => {
    const kitwanga = {
      headline: 'Road closure',
      description: 'Rockslide near Kitwanga',
      event_type: 'INCIDENT',
      roads: [{ name: 'Highway 37' }],
      geography: {
        type: 'LineString',
        // GeoJSON order: longitude, then latitude.
        coordinates: [
          [-128.31, 54.83],
          [-128.3, 54.84],
        ],
      },
    };

    const { feed, events } = parseOpen511Events(200, { events: [kitwanga] }, PATH);

    expect(feed).toEqual({ source: 'road_bc', ok: true, detail: '0 near the Route' });
    expect(events).toEqual([]);
  });

  it('keeps a Point near the Route, naming the road and falling back to the headline', () => {
    const nearby = {
      headline: 'Construction',
      roads: [{ name: 'Highway 1' }],
      geography: { type: 'Point', coordinates: [-114.0866, 51.0255] },
    };

    const { events } = parseOpen511Events(200, { events: [nearby] }, PATH);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: 'road_bc', road: 'Highway 1', description: 'Construction' });
  });

  it('reports a feed that did not answer as failed', () => {
    expect(parseOpen511Events(503, {}, PATH).feed.detail).toBe('DriveBC answered HTTP 503.');
  });
});

describe('checkSources', () => {
  const places = {
    start: {
      ok: true,
      detail: 'Calgary, AB, Canada',
      query: 'Calgary',
      address: 'Calgary, AB, Canada',
      lat: CALGARY.lat,
      lng: CALGARY.lng,
    },
    destination: { ok: true, detail: 'Banff, AB, Canada', query: 'Banff', lat: BANFF.lat, lng: BANFF.lng },
  };
  const route = { ok: true, detail: '', durationSec: 5100, distanceKm: 127 };
  const input = {
    places,
    route,
    path: PATH,
    departure: new Date('2026-07-15T20:30:00.000Z'),
    arrival: new Date('2026-07-16T00:00:00.000Z'),
    zone: 'America/Edmonton',
  };

  function recorder(answer: (url: URL) => unknown): { fetchImpl: typeof fetch; hosts: string[] } {
    const hosts: string[] = [];
    const fetchImpl: typeof fetch = (request) => {
      const url = new URL(typeof request === 'string' ? request : request instanceof URL ? request.href : request.url);
      hosts.push(url.host);
      const body = answer(url);
      if (body instanceof Error) return Promise.reject(body);
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    return { fetchImpl, hosts };
  }

  it('asks the keyless daylight source only, and records weather as skipped with no Google key', async () => {
    const { fetchImpl, hosts } = recorder(() => ({
      status: 'OK',
      results: { sunrise: '2026-07-15T11:30:00+00:00', sunset: '2026-07-16T04:00:00+00:00' },
    }));

    const result = await checkSources({ ...input, keys: { roadBcEnabled: false } }, fetchImpl);

    expect(new Set(hosts)).toEqual(new Set(['api.sunrise-sunset.org']));
    expect(result.weather.start.detail).toBe('Skipped: the place was not found.');
    expect(result.roads.feeds).toEqual([]);
    expect(result.route).toEqual(route);
  });

  it('skips roads when the Route has no points to measure against', async () => {
    const { fetchImpl } = recorder(() => []);

    const result = await checkSources(
      { ...input, path: [], keys: { road_alberta: 'test-alberta-key', roadBcEnabled: false } },
      fetchImpl,
    );

    expect(result.roads.feeds).toEqual([
      { source: 'road_alberta', ok: false, detail: 'Skipped: both places are needed.' },
    ]);
  });

  it('records a host that never answered without hiding the sources that did, and stores no key', async () => {
    const { fetchImpl } = recorder((url) => {
      switch (url.host) {
        case 'weather.googleapis.com':
          return new Error('socket hang up');
        case 'api.sunrise-sunset.org':
          return { status: 'OK', results: { sunrise: '2026-07-15T11:30:00+00:00', sunset: '2026-07-16T04:00:00+00:00' } };
        default:
          return [{ RoadwayName: 'Hwy 1', Description: 'Collision', Latitude: 51.0891, Longitude: -115.3441 }];
      }
    });

    const result = await checkSources(
      { ...input, keys: { google: 'test-google-key', road_alberta: 'test-alberta-key', roadBcEnabled: false } },
      fetchImpl,
    );

    expect(result.weather.start).toEqual({ ok: false, detail: 'Could not reach weather.googleapis.com.' });
    expect(result.route.durationSec).toBe(5100);
    expect(result.daylight.start.ok).toBe(true);
    expect(result.roads.events).toHaveLength(1);
    expect(result.roads.events[0]?.distanceKm).toBeLessThan(25);

    const raw = JSON.stringify(result);
    expect(raw).not.toContain('test-google-key');
    expect(raw).not.toContain('test-alberta-key');
    expect(raw).not.toContain('key=');
    expect(() => SourceCheckResultSchema.parse(result)).not.toThrow();
  });
});

describe('offerRoutes', () => {
  function recorder(answer: (url: URL) => unknown): { fetchImpl: typeof fetch; hosts: string[] } {
    const hosts: string[] = [];
    const fetchImpl: typeof fetch = (request) => {
      const url = new URL(typeof request === 'string' ? request : request instanceof URL ? request.href : request.url);
      hosts.push(url.host);
      return Promise.resolve(new Response(JSON.stringify(answer(url)), { status: 200 }));
    };
    return { fetchImpl, hosts };
  }

  it('offers the fixed made-up Routes without calling anyone when the fake provider is set', async () => {
    const { fetchImpl, hosts } = recorder(() => ({}));

    const result = await offerRoutes(
      { startPoint: 'Calgary', destination: 'Red Deer', key: undefined, provider: 'fake' },
      fetchImpl,
    );

    expect(hosts).toEqual([]);
    expect(result.ok && result.offer.routes.map((route) => route.description)).toEqual([
      'Test Route A',
      'Test Route B',
      'Test Route C',
    ]);
  });

  it('offers nothing and says so when Google has no key saved', async () => {
    const { fetchImpl, hosts } = recorder(() => ({}));

    const result = await offerRoutes(
      { startPoint: 'Calgary', destination: 'Banff', key: undefined, provider: 'google' },
      fetchImpl,
    );

    expect(hosts).toEqual([]);
    expect(result).toEqual({ ok: false, detail: 'No Google Maps key is saved.' });
  });

  it('stops at a place Google refuses and asks for no Route', async () => {
    const { fetchImpl, hosts } = recorder(() => ({
      status: 'REQUEST_DENIED',
      error_message: 'The provided API key is invalid.',
    }));

    const result = await offerRoutes(
      { startPoint: 'Calgary', destination: 'Banff', key: 'test-google-key', provider: 'google' },
      fetchImpl,
    );

    expect(new Set(hosts)).toEqual(new Set(['maps.googleapis.com']));
    expect(result).toEqual({ ok: false, detail: 'Geocoding refused: The provided API key is invalid.' });
  });

  it('offers the Routes Google finds, with their places and Estimated Durations', async () => {
    const { fetchImpl } = recorder((url) => {
      if (url.host === 'routes.googleapis.com') {
        return { routes: [{ duration: '5100s', distanceMeters: 127000, polyline: { encodedPolyline: '_p~iF' } }] };
      }
      const address = url.searchParams.get('address') ?? '';
      return {
        status: 'OK',
        results: [
          {
            formatted_address: `${address}, AB, Canada`,
            geometry: { location: address === 'Banff' ? BANFF : CALGARY },
          },
        ],
      };
    });

    const result = await offerRoutes(
      { startPoint: 'Calgary', destination: 'Banff', key: 'test-google-key', provider: 'google' },
      fetchImpl,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.places.start).toEqual({ address: 'Calgary, AB, Canada', ...CALGARY });
    expect(result.offer.routes).toEqual([
      {
        description: 'Route 1',
        durationSec: 5100,
        distanceKm: 127,
        estimatedDurationSec: estimatedDurationSec(5100),
        polyline: '_p~iF',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('test-google-key');
  });
});
