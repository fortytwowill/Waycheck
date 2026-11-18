import { ROAD_EVENT_CORRIDOR_KM, ROAD_EVENT_LIMIT } from '../config';
import {
  distanceToSegmentKm,
  googleWeatherCondition,
  type LatLng,
  type RoadEvent,
  type RoadFeedSource,
  type SourceCheckResult,
} from '../domain/source-check';
import {
  asObject,
  fetchText,
  googleWeatherUrl,
  localDateIso,
  parseJson,
  SourceUnreachableError,
  sunriseSunsetUrl,
  text,
  type FetchLike,
  type Json,
} from './http';
import { classifyGeocodeResponse, classifyWeatherResponse, IBI_BASE } from './probes';

/**
 * Asks every outside source about a declared Journey (`docs/adr/0011`). Each
 * pure parser is exported and tested against recorded response shapes;
 * `checkSources` is the thin network layer around them.
 *
 * A source that fails is a failed outcome in the result, never a thrown error,
 * so the job that calls this completes and the failure is on the record. Nothing
 * here puts a URL or a key in a result: both ride in the URL, and a failure
 * message names only the host.
 */

type Place = SourceCheckResult['places']['start'];
type Weather = SourceCheckResult['weather']['start'];
type Daylight = SourceCheckResult['daylight']['start'];
type Route = SourceCheckResult['route'];
type Feed = SourceCheckResult['roads']['feeds'][number];
type KeyedFeed = Exclude<RoadFeedSource, 'road_bc'>;

/** One road feed's outcome with the events it reported near the Route. */
export interface FeedResult {
  readonly feed: Feed;
  readonly events: RoadEvent[];
}

export interface SourceKeys {
  readonly google?: string | undefined;
  readonly road_alberta?: string | undefined;
  readonly road_saskatchewan?: string | undefined;
  readonly road_manitoba?: string | undefined;
  readonly roadBcEnabled: boolean;
}

export interface SourceCheckInput {
  readonly startPoint: string;
  readonly destination: string;
  readonly departure: Date;
  readonly arrival: Date;
  readonly zone: string;
  readonly keys: SourceKeys;
}

const SKIPPED_PLACE = 'Skipped: the place was not found.';
const SKIPPED_PAIR = 'Skipped: both places are needed.';
const KEYED_FEEDS: readonly KeyedFeed[] = ['road_alberta', 'road_saskatchewan', 'road_manitoba'];

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseGeocode(json: unknown, query: string): Place {
  const body = asObject(json);
  const status = text(body.status);
  const first = asObject(Array.isArray(body.results) ? body.results[0] : undefined);
  const location = asObject(asObject(first.geometry).location);
  const address = text(first.formatted_address);
  const lat = num(location.lat);
  const lng = num(location.lng);

  if (status === 'OK') {
    if (address === undefined || lat === undefined || lng === undefined) {
      return { ok: false, query, detail: 'Google answered OK with no usable place.' };
    }
    return { ok: true, detail: address, query, address, lat, lng };
  }
  if (status === 'ZERO_RESULTS') {
    return { ok: false, query, detail: `Google found no place called "${query}" in Canada.` };
  }
  return { ok: false, query, detail: classifyGeocodeResponse(json).detail };
}

export function parseCurrentWeather(status: number, json: unknown): Weather {
  const body = asObject(json);
  if (status === 200 && body.weatherCondition !== undefined) {
    const condition = asObject(body.weatherCondition);
    const description = text(asObject(condition.description).text);
    const temperature = asObject(body.temperature);
    return {
      ok: true,
      detail: description ?? 'no description',
      condition: googleWeatherCondition(text(condition.type) ?? ''),
      description,
      // Only Celsius is stored as Celsius: a Fahrenheit reading is left out
      // rather than converted.
      temperatureC: temperature.unit === 'CELSIUS' ? num(temperature.degrees) : undefined,
    };
  }
  return { ok: false, detail: classifyWeatherResponse(status, json).detail };
}

export function parseSun(json: unknown): Daylight {
  const body = asObject(json);
  const status = text(body.status);
  const results = asObject(body.results);
  const sunrise = text(results.sunrise);
  const sunset = text(results.sunset);
  if (status === 'OK' && sunrise && sunset) return { ok: true, detail: '', sunrise, sunset };
  return { ok: false, detail: `sunrise-sunset.org answered ${status ?? 'nothing readable'}.` };
}

export function parseRoute(status: number, json: unknown): Route {
  const body = asObject(json);
  if (status === 200) {
    const first = asObject(Array.isArray(body.routes) ? body.routes[0] : undefined);
    // Google writes the duration as a string such as "5100s", and may add
    // decimals. A zero distance is left out of the JSON altogether.
    const seconds = Number(text(first.duration)?.slice(0, -1));
    if (!Number.isFinite(seconds)) return { ok: false, detail: 'Google found no driving route.' };
    return {
      ok: true,
      detail: '',
      durationSec: Math.round(seconds),
      distanceKm: Math.round((num(first.distanceMeters) ?? 0) / 100) / 10,
    };
  }
  return { ok: false, detail: `Routes refused: ${text(asObject(body.error).message) ?? `HTTP ${String(status)}`}` };
}

/**
 * 511 Alberta, Saskatchewan and Manitoba share one vendor API. Items without a
 * numeric `Latitude` and `Longitude` are skipped rather than thrown on: the
 * Saskatchewan and Manitoba field names are assumed identical to Alberta's.
 */
export function parseIbiEvents(
  status: number,
  body: string,
  source: KeyedFeed,
  a: LatLng,
  b: LatLng,
): FeedResult {
  const parsed = parseJson(body);
  if (status === 200 && Array.isArray(parsed)) {
    const events = parsed.flatMap((item: unknown): RoadEvent[] => {
      const event = asObject(item);
      const lat = num(event.Latitude);
      const lng = num(event.Longitude);
      if (lat === undefined || lng === undefined) return [];
      const distanceKm = distanceToSegmentKm({ lat, lng }, a, b);
      if (distanceKm > ROAD_EVENT_CORRIDOR_KM) return [];
      return [
        {
          source,
          road: text(event.RoadwayName) ?? '',
          description: text(event.Description) ?? text(event.EventType) ?? '',
          distanceKm,
        },
      ];
    });
    return { feed: { source, ok: true, detail: `${String(events.length)} near the Route` }, events };
  }
  const detail =
    status === 400 && /Invalid Key/i.test(body) ? 'The key was refused.' : `Answered HTTP ${String(status)}.`;
  return { feed: { source, ok: false, detail }, events: [] };
}

/** GeoJSON coordinates are `[longitude, latitude]`. */
function coordinatesOf(geography: Json): LatLng[] {
  const raw =
    geography.type === 'Point'
      ? [geography.coordinates]
      : geography.type === 'LineString' && Array.isArray(geography.coordinates)
        ? (geography.coordinates as unknown[])
        : [];
  return raw.flatMap((position): LatLng[] =>
    Array.isArray(position) && num(position[0]) !== undefined && num(position[1]) !== undefined
      ? [{ lat: position[1] as number, lng: position[0] as number }]
      : [],
  );
}

export function parseOpen511Events(status: number, json: unknown, a: LatLng, b: LatLng): FeedResult {
  const items = asObject(json).events;
  if (status !== 200 || !Array.isArray(items)) {
    return {
      feed: { source: 'road_bc', ok: false, detail: `DriveBC answered HTTP ${String(status)}.` },
      events: [],
    };
  }
  const events = items.flatMap((item: unknown): RoadEvent[] => {
    const event = asObject(item);
    // ponytail: nearest vertex of a LineString, not nearest point on its segments
    const distances = coordinatesOf(asObject(event.geography)).map((at) => distanceToSegmentKm(at, a, b));
    const distanceKm = Math.min(...distances);
    if (distances.length === 0 || distanceKm > ROAD_EVENT_CORRIDOR_KM) return [];
    const roads: unknown[] = Array.isArray(event.roads) ? event.roads : [];
    return [
      {
        source: 'road_bc',
        road: text(asObject(roads[0]).name) ?? '',
        description: text(event.description) ?? text(event.headline) ?? '',
        distanceKm,
      },
    ];
  });
  return { feed: { source: 'road_bc', ok: true, detail: `${String(events.length)} near the Route` }, events };
}

/** A host that never answered becomes that check's failed outcome; anything else is a bug. */
async function guarded<T>(run: () => Promise<T>, failed: (detail: string) => T): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    if (error instanceof SourceUnreachableError) return failed(error.message);
    throw error;
  }
}

async function geocode(query: string, key: string | undefined, fetchImpl: FetchLike): Promise<Place> {
  if (!key) return { ok: false, detail: 'No Google Maps key is saved.', query };
  return guarded(
    async () => {
      const answer = await fetchText(
        `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(query)}&components=country:CA&key=${encodeURIComponent(key)}`,
        fetchImpl,
      );
      return parseGeocode(parseJson(answer.body), query);
    },
    (detail) => ({ ok: false, detail, query }),
  );
}

function locationOf(place: Place): LatLng | undefined {
  return place.ok && place.lat !== undefined && place.lng !== undefined
    ? { lat: place.lat, lng: place.lng }
    : undefined;
}

async function weatherAt(
  at: LatLng | undefined,
  key: string | undefined,
  fetchImpl: FetchLike,
): Promise<Weather> {
  if (!at || !key) return { ok: false, detail: SKIPPED_PLACE };
  return guarded(
    async () => {
      const answer = await fetchText(googleWeatherUrl(key, at), fetchImpl);
      return parseCurrentWeather(answer.status, parseJson(answer.body));
    },
    (detail) => ({ ok: false, detail }),
  );
}

async function sunAt(
  at: LatLng | undefined,
  instant: Date,
  zone: string,
  fetchImpl: FetchLike,
): Promise<Daylight> {
  if (!at) return { ok: false, detail: SKIPPED_PLACE };
  const date = localDateIso(instant, zone);
  return guarded(
    async () => {
      const answer = await fetchText(sunriseSunsetUrl(at, date), fetchImpl);
      return parseSun(parseJson(answer.body));
    },
    (detail) => ({ ok: false, detail }),
  );
}

async function routeBetween(
  from: LatLng | undefined,
  to: LatLng | undefined,
  key: string | undefined,
  fetchImpl: FetchLike,
): Promise<Route> {
  if (!from || !to || !key) return { ok: false, detail: SKIPPED_PAIR };
  const [origin, destination] = [from, to].map((at) => ({
    location: { latLng: { latitude: at.lat, longitude: at.lng } },
  }));
  return guarded(
    async () => {
      const answer = await fetchText('https://routes.googleapis.com/directions/v2:computeRoutes', fetchImpl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters',
        },
        body: JSON.stringify({ origin, destination, travelMode: 'DRIVE' }),
      });
      return parseRoute(answer.status, parseJson(answer.body));
    },
    (detail) => ({ ok: false, detail }),
  );
}

async function fetchFeed(
  source: RoadFeedSource,
  keys: SourceKeys,
  a: LatLng,
  b: LatLng,
  fetchImpl: FetchLike,
): Promise<FeedResult> {
  if (source === 'road_bc') {
    // ponytail: first 500 active events; page with offset if BC routes matter
    const answer = await fetchText(
      'https://api.open511.gov.bc.ca/events?format=json&status=ACTIVE&limit=500',
      fetchImpl,
    );
    return parseOpen511Events(answer.status, parseJson(answer.body), a, b);
  }
  const answer = await fetchText(
    `${IBI_BASE[source]}/api/v2/get/event?key=${encodeURIComponent(keys[source] ?? '')}&format=json`,
    fetchImpl,
  );
  return parseIbiEvents(answer.status, answer.body, source, a, b);
}

async function roadsBetween(
  a: LatLng | undefined,
  b: LatLng | undefined,
  keys: SourceKeys,
  fetchImpl: FetchLike,
): Promise<SourceCheckResult['roads']> {
  const configured: RoadFeedSource[] = [
    ...KEYED_FEEDS.filter((source) => keys[source]),
    ...(keys.roadBcEnabled ? (['road_bc'] as const) : []),
  ];

  const results = await Promise.all(
    configured.map((source): Promise<FeedResult> => {
      const failed = (detail: string): FeedResult => ({
        feed: { source, ok: false, detail },
        events: [],
      });
      if (!a || !b) return Promise.resolve(failed(SKIPPED_PAIR));
      return guarded(() => fetchFeed(source, keys, a, b, fetchImpl), failed);
    }),
  );

  return {
    feeds: results.map((result) => result.feed),
    events: results
      .flatMap((result) => result.events)
      .sort((x, y) => x.distanceKm - y.distanceKm)
      .slice(0, ROAD_EVENT_LIMIT)
      .map((event) => ({ ...event, distanceKm: Math.round(event.distanceKm * 10) / 10 })),
  };
}

export async function checkSources(
  input: SourceCheckInput,
  fetchImpl: FetchLike = fetch,
): Promise<SourceCheckResult> {
  const { keys } = input;

  // Everything else needs the two places, so geocoding finishes first.
  const [start, destination] = await Promise.all([
    geocode(input.startPoint, keys.google, fetchImpl),
    geocode(input.destination, keys.google, fetchImpl),
  ]);
  const from = locationOf(start);
  const to = locationOf(destination);

  const [weatherStart, weatherDestination, sunStart, sunDestination, route, roads] = await Promise.all([
    weatherAt(from, keys.google, fetchImpl),
    weatherAt(to, keys.google, fetchImpl),
    sunAt(from, input.departure, input.zone, fetchImpl),
    sunAt(to, input.arrival, input.zone, fetchImpl),
    routeBetween(from, to, keys.google, fetchImpl),
    roadsBetween(from, to, keys, fetchImpl),
  ]);

  return {
    places: { start, destination },
    weather: { start: weatherStart, destination: weatherDestination },
    daylight: { start: sunStart, destination: sunDestination },
    route,
    roads,
  };
}
