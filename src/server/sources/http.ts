import { SOURCE_PROBE_TIMEOUT_MS } from '../config';
import type { LatLng } from '../domain/source-check';

/**
 * What `check.ts` (a declared Journey) and `probes.ts` (a Settings key test)
 * share about the outside services: one timed fetch, the readers for what comes
 * back, and the request URLs, so the two cannot drift apart. A failure carries
 * only the host, never the URL: the URL holds the API key.
 */

export type FetchLike = typeof fetch;

/** Thrown when the host never answered; its message is safe to show and to store. */
export class SourceUnreachableError extends Error {}

export async function fetchText(
  url: string,
  fetchImpl: FetchLike,
  init: RequestInit = {},
): Promise<{ status: number; body: string }> {
  const host = new URL(url).host;
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(SOURCE_PROBE_TIMEOUT_MS),
    });
    return { status: response.status, body: await response.text() };
  } catch (error: unknown) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new SourceUnreachableError(
      timedOut
        ? `No answer from ${host} within ${String(SOURCE_PROBE_TIMEOUT_MS / 1000)} s.`
        : `Could not reach ${host}.`,
    );
  }
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json {
  return typeof value === 'object' && value !== null ? (value as Json) : {};
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The calendar date on a wall clock in `zone`, as `YYYY-MM-DD` (the `en-CA` format). */
export function localDateIso(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(instant);
}

export function sunriseSunsetUrl(at: LatLng, date: string): string {
  return `https://api.sunrise-sunset.org/json?lat=${String(at.lat)}&lng=${String(at.lng)}&formatted=0&date=${date}`;
}

export function googleWeatherUrl(key: string, at: LatLng): string {
  return `https://weather.googleapis.com/v1/currentConditions:lookup?key=${encodeURIComponent(key)}&location.latitude=${String(at.lat)}&location.longitude=${String(at.lng)}`;
}
