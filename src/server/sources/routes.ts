import { MAX_ROUTE_OPTIONS } from '../config';
import {
  estimatedDurationSec,
  type RouteOffer,
  type RouteOption,
} from '../domain/route';
import type { LatLng, SourceCheckResult } from '../domain/source-check';
import { asObject, fetchText, parseJson, text, type FetchLike } from './http';
import { guarded, num } from './check';
import { classifyGeocodeResponse } from './probes';

/**
 * Looks up the two places and the Routes between them (`docs/adr/0014`). The
 * Traveller picks one of these numbered Routes; the arrival and the later source
 * checks follow from that pick. `MAPS_PROVIDER=fake` gives one fixed made-up
 * offer for tests and local runs.
 */

type Place = SourceCheckResult['places']['start'];

export interface OfferInput {
  readonly startPoint: string;
  readonly destination: string;
  readonly key: string | undefined;
  readonly provider: 'fake' | 'google';
}

export type OfferResult =
  | { readonly ok: true; readonly offer: RouteOffer }
  | { readonly ok: false; readonly detail: string };

type RoutesResult = { readonly ok: true; readonly routes: RouteOption[] } | { readonly ok: false; readonly detail: string };

function fakeRoute(description: string, durationSec: number, distanceKm: number): RouteOption {
  return {
    description,
    durationSec,
    distanceKm,
    estimatedDurationSec: estimatedDurationSec(durationSec),
    polyline: null,
  };
}

/** Made-up Routes for tests and local runs only; the durations are the ones the test fixtures use. */
const FAKE_OFFER: RouteOffer = {
  places: {
    start: { lat: 51.0447, lng: -114.0719 },
    destination: { lat: 52.2681, lng: -113.8112 },
  },
  routes: [
    fakeRoute('Test Route A', 9240, 255),
    fakeRoute('Test Route B', 10800, 300),
    fakeRoute('Test Route C', 4620, 130),
  ],
};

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

/** Google's driving Routes, at most MAX_ROUTE_OPTIONS of them, each with its Estimated Duration. */
export function parseRoutes(status: number, json: unknown): RoutesResult {
  const body = asObject(json);
  if (status !== 200) {
    return { ok: false, detail: `Routes refused: ${text(asObject(body.error).message) ?? `HTTP ${String(status)}`}` };
  }
  const raw: unknown[] = Array.isArray(body.routes) ? body.routes : [];
  const routes = raw.slice(0, MAX_ROUTE_OPTIONS).flatMap((item: unknown, index): RouteOption[] => {
    const route = asObject(item);
    // Google writes the duration as a string such as "5100s", and may add decimals.
    const seconds = Math.round(Number(text(route.duration)?.slice(0, -1)));
    if (!Number.isFinite(seconds) || seconds <= 0) return [];
    return [
      {
        description: text(route.description) ?? `Route ${String(index + 1)}`,
        durationSec: seconds,
        // A zero distance is left out of the JSON altogether.
        distanceKm: Math.round((num(route.distanceMeters) ?? 0) / 100) / 10,
        estimatedDurationSec: estimatedDurationSec(seconds),
        polyline: text(asObject(route.polyline).encodedPolyline) ?? null,
      },
    ];
  });
  return routes.length === 0
    ? { ok: false, detail: 'Google found no driving route.' }
    : { ok: true, routes };
}

async function geocode(query: string, key: string, fetchImpl: FetchLike): Promise<Place> {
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

async function routesBetween(
  from: LatLng,
  to: LatLng,
  key: string,
  fetchImpl: FetchLike,
): Promise<RoutesResult> {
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
          'X-Goog-FieldMask':
            'routes.duration,routes.distanceMeters,routes.description,routes.polyline.encodedPolyline',
        },
        body: JSON.stringify({ origin, destination, travelMode: 'DRIVE', computeAlternativeRoutes: true }),
      });
      return parseRoutes(answer.status, parseJson(answer.body));
    },
    (detail) => ({ ok: false, detail }),
  );
}

function pointOf(place: Place): LatLng | undefined {
  return place.ok && place.lat !== undefined && place.lng !== undefined
    ? { lat: place.lat, lng: place.lng }
    : undefined;
}

/** The place as the offer stores it: its address when Google gave one, and its coordinates. */
function placeOf(place: Place, at: LatLng): RouteOffer['places']['start'] {
  return place.address === undefined ? at : { address: place.address, ...at };
}

export async function offerRoutes(input: OfferInput, fetchImpl: FetchLike = fetch): Promise<OfferResult> {
  if (input.provider === 'fake') return { ok: true, offer: FAKE_OFFER };
  if (!input.key) return { ok: false, detail: 'No Google Maps key is saved.' };

  const start = await geocode(input.startPoint, input.key, fetchImpl);
  const destination = await geocode(input.destination, input.key, fetchImpl);
  const from = pointOf(start);
  const to = pointOf(destination);
  if (!from) return { ok: false, detail: start.detail };
  if (!to) return { ok: false, detail: destination.detail };

  const routes = await routesBetween(from, to, input.key, fetchImpl);
  if (!routes.ok) return routes;
  return {
    ok: true,
    offer: {
      places: { start: placeOf(start, from), destination: placeOf(destination, to) },
      routes: routes.routes,
    },
  };
}
