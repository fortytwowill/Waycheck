import { ROAD_EVENT_CORRIDOR_KM, ROAD_EVENT_LIMIT } from '../config';
import { distanceToPathKm } from '../domain/route';
import {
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
import { classifyWeatherResponse, IBI_BASE } from './probes';

/**
 * Asks the outside sources about a declared Journey (`docs/adr/0011`). The
 * places and the Route are already known (`routes.ts`); this asks about weather,
 * daylight and road events along the chosen Route. Each pure parser is exported
 * and tested against recorded response shapes; `checkSources` is the thin
 * network layer around them.
 *
 * A source that fails is a failed outcome in the result, never a thrown error,
 * so the job that calls this completes and the failure is on the record. Nothing
 * here puts a URL or a key in a result: both ride in the URL, and a failure
 * message names only the host.
 */

type Place = SourceCheckResult['places']['start'];
type Weather = SourceCheckResult['weather']['start'];
type Daylight = SourceCheckResult['daylight']['start'];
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
  readonly places: SourceCheckResult['places'];
  readonly route: SourceCheckResult['route'];
  /** The chosen Route as driven, from start to destination. */
  readonly path: readonly LatLng[];
  readonly departure: Date;
  readonly arrival: Date;
  readonly zone: string;
  readonly keys: SourceKeys;
}

const SKIPPED_PLACE = 'Skipped: the place was not found.';
const SKIPPED_PAIR = 'Skipped: both places are needed.';
const KEYED_FEEDS: readonly KeyedFeed[] = ['road_alberta', 'road_saskatchewan', 'road_manitoba'];

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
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

/**
 * 511 Alberta, Saskatchewan and Manitoba share one vendor API. Items without a
 * numeric `Latitude` and `Longitude` are skipped rather than thrown on: the
 * Saskatchewan and Manitoba field names are assumed identical to Alberta's.
 */
export function parseIbiEvents(
  status: number,
  body: string,
  source: KeyedFeed,
  path: readonly LatLng[],
): FeedResult {
  const parsed = parseJson(body);
  if (status === 200 && Array.isArray(parsed)) {
    const events = parsed.flatMap((item: unknown): RoadEvent[] => {
      const event = asObject(item);
      const lat = num(event.Latitude);
      const lng = num(event.Longitude);
      if (lat === undefined || lng === undefined) return [];
      const distanceKm = distanceToPathKm({ lat, lng }, path);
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

export function parseOpen511Events(status: number, json: unknown, path: readonly LatLng[]): FeedResult {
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
    const distances = coordinatesOf(asObject(event.geography)).map((at) => distanceToPathKm(at, path));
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
export async function guarded<T>(run: () => Promise<T>, failed: (detail: string) => T): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    if (error instanceof SourceUnreachableError) return failed(error.message);
    throw error;
  }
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

async function fetchFeed(
  source: RoadFeedSource,
  keys: SourceKeys,
  path: readonly LatLng[],
  fetchImpl: FetchLike,
): Promise<FeedResult> {
  if (source === 'road_bc') {
    // ponytail: first 500 active events; page with offset if BC routes matter
    const answer = await fetchText(
      'https://api.open511.gov.bc.ca/events?format=json&status=ACTIVE&limit=500',
      fetchImpl,
    );
    return parseOpen511Events(answer.status, parseJson(answer.body), path);
  }
  const answer = await fetchText(
    `${IBI_BASE[source]}/api/v2/get/event?key=${encodeURIComponent(keys[source] ?? '')}&format=json`,
    fetchImpl,
  );
  return parseIbiEvents(answer.status, answer.body, source, path);
}

async function roadsAlong(
  path: readonly LatLng[],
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
      if (path.length === 0) return Promise.resolve(failed(SKIPPED_PAIR));
      return guarded(() => fetchFeed(source, keys, path, fetchImpl), failed);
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
  const { keys, places } = input;
  const from = locationOf(places.start);
  const to = locationOf(places.destination);

  const [weatherStart, weatherDestination, sunStart, sunDestination, roads] = await Promise.all([
    weatherAt(from, keys.google, fetchImpl),
    weatherAt(to, keys.google, fetchImpl),
    sunAt(from, input.departure, input.zone, fetchImpl),
    sunAt(to, input.arrival, input.zone, fetchImpl),
    roadsAlong(input.path, keys, fetchImpl),
  ]);

  return {
    places,
    weather: { start: weatherStart, destination: weatherDestination },
    daylight: { start: sunStart, destination: sunDestination },
    route: input.route,
    roads,
  };
}
