import { z } from 'zod';

import { weatherCondition, type WeatherCondition } from '../db/schema';

/**
 * What the outside sources said about a declared Journey (`docs/adr/0011`), and
 * the pure rules for reading it. Stored as jsonb for audit and validated with
 * `SourceCheckResultSchema` every time it is read back: a row written by an
 * older version of the code must not be trusted to have today's shape.
 */

const Outcome = z.object({ ok: z.boolean(), detail: z.string() });

const Place = Outcome.extend({
  query: z.string(),
  address: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

const Weather = Outcome.extend({
  condition: z.enum(weatherCondition.enumValues).optional(),
  description: z.string().optional(),
  temperatureC: z.number().optional(),
});

/** Sunrise and sunset as ISO strings. */
const Daylight = Outcome.extend({
  sunrise: z.string().optional(),
  sunset: z.string().optional(),
});

const Route = Outcome.extend({
  durationSec: z.number().optional(),
  distanceKm: z.number().optional(),
});

export const RoadFeedSourceSchema = z.enum([
  'road_alberta',
  'road_saskatchewan',
  'road_manitoba',
  'road_bc',
]);
export type RoadFeedSource = z.infer<typeof RoadFeedSourceSchema>;

const RoadEventSchema = z.object({
  source: RoadFeedSourceSchema,
  road: z.string(),
  description: z.string(),
  distanceKm: z.number(),
});
export type RoadEvent = z.infer<typeof RoadEventSchema>;

const Roads = z.object({
  feeds: z.array(Outcome.extend({ source: RoadFeedSourceSchema })),
  events: z.array(RoadEventSchema),
});

export const SourceCheckResultSchema = z.object({
  places: z.object({ start: Place, destination: Place }),
  weather: z.object({ start: Weather, destination: Weather }),
  daylight: z.object({ start: Daylight, destination: Daylight }),
  route: Route,
  roads: Roads,
});
export type SourceCheckResult = z.infer<typeof SourceCheckResultSchema>;

/**
 * Google's weather condition types, grouped by the answer a Traveller could
 * have given. Anything unlisted is `other`. Google has no fog type, so
 * `fog_or_smoke` is never produced by the source.
 */
const GOOGLE_CONDITIONS: readonly (readonly [WeatherCondition, readonly string[]])[] = [
  ['clear', ['CLEAR', 'MOSTLY_CLEAR', 'PARTLY_CLOUDY', 'MOSTLY_CLOUDY', 'CLOUDY']],
  ['wind', ['WINDY']],
  [
    'rain',
    [
      'WIND_AND_RAIN',
      'LIGHT_RAIN_SHOWERS',
      'CHANCE_OF_SHOWERS',
      'SCATTERED_SHOWERS',
      'RAIN_SHOWERS',
      'HEAVY_RAIN_SHOWERS',
      'LIGHT_TO_MODERATE_RAIN',
      'MODERATE_TO_HEAVY_RAIN',
      'RAIN',
      'LIGHT_RAIN',
      'HEAVY_RAIN',
      'RAIN_PERIODICALLY_HEAVY',
      'THUNDERSTORM',
      'THUNDERSHOWER',
      'LIGHT_THUNDERSTORM_RAIN',
      'SCATTERED_THUNDERSTORMS',
      'HEAVY_THUNDERSTORM',
    ],
  ],
  [
    'snow',
    [
      'LIGHT_SNOW_SHOWERS',
      'CHANCE_OF_SNOW_SHOWERS',
      'SCATTERED_SNOW_SHOWERS',
      'SNOW_SHOWERS',
      'HEAVY_SNOW_SHOWERS',
      'LIGHT_TO_MODERATE_SNOW',
      'MODERATE_TO_HEAVY_SNOW',
      'SNOW',
      'LIGHT_SNOW',
      'HEAVY_SNOW',
      'SNOWSTORM',
      'SNOW_PERIODICALLY_HEAVY',
      'HEAVY_SNOW_STORM',
      'BLOWING_SNOW',
    ],
  ],
  ['ice', ['RAIN_AND_SNOW', 'HAIL', 'HAIL_SHOWERS']],
];

const CONDITION_BY_GOOGLE_TYPE: Readonly<Record<string, WeatherCondition>> = Object.fromEntries(
  GOOGLE_CONDITIONS.flatMap(([condition, types]) => types.map((type) => [type, condition] as const)),
);

export function googleWeatherCondition(type: string): WeatherCondition {
  // `hasOwn`: the type comes from outside, and "constructor" is not a condition.
  return Object.hasOwn(CONDITION_BY_GOOGLE_TYPE, type)
    ? (CONDITION_BY_GOOGLE_TYPE[type] ?? 'other')
    : 'other';
}

export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

const KM_PER_DEGREE_LAT = 110.574;
const KM_PER_DEGREE_LNG_AT_EQUATOR = 111.32;

/**
 * How far a point is from the segment `a`–`b`, in kilometres. Equirectangular
 * projection at the segment's mean latitude: good to a fraction of a percent
 * over the hundreds of kilometres a road Journey spans, with no dependency.
 */
export function distanceToSegmentKm(p: LatLng, a: LatLng, b: LatLng): number {
  const kmPerDegreeLng =
    KM_PER_DEGREE_LNG_AT_EQUATOR * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const project = (q: LatLng) => ({ x: q.lng * kmPerDegreeLng, y: q.lat * KM_PER_DEGREE_LAT });

  const point = project(p);
  const from = project(a);
  const to = project(b);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  // The nearest spot on the segment, clamped to its ends. A zero-length
  // segment is its one point.
  const along =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (from.x + along * dx), point.y - (from.y + along * dy));
}

export interface DaylightTimes {
  readonly departure: Date;
  readonly arrival: Date;
  readonly startSunrise: Date;
  readonly startSunset: Date;
  readonly destinationSunrise: Date;
  readonly destinationSunset: Date;
}

/** Whether any part of the Journey falls outside daylight. Exactly at sunrise or sunset is daylight. */
export function isInTheDark(i: DaylightTimes): boolean {
  return (
    i.departure.getTime() < i.startSunrise.getTime() ||
    i.departure.getTime() > i.startSunset.getTime() ||
    i.arrival.getTime() < i.destinationSunrise.getTime() ||
    i.arrival.getTime() > i.destinationSunset.getTime()
  );
}
