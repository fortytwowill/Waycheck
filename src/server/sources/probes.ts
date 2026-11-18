import { formatWallTime } from '../domain/parse-time';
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
} from './http';

/**
 * Live checks for the outside services a Company configures in Settings. Each
 * classifier is pure and tested against recorded response shapes; `probeSource`
 * is the thin network layer around them. Nothing here ever puts a URL or a key
 * in a result or a log line.
 */

export type ProbeSource =
  | 'google_maps'
  | 'road_alberta'
  | 'road_saskatchewan'
  | 'road_manitoba'
  | 'road_bc'
  | 'sunrise_sunset';

export interface ProbeResult {
  readonly ok: boolean;
  readonly detail: string;
}

/** 511 Alberta, Saskatchewan Hotline and Manitoba 511 share one vendor API. */
export function classifyIbiResponse(status: number, bodyText: string): ProbeResult {
  if (status === 200) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (Array.isArray(parsed)) {
        return { ok: true, detail: `Answered with ${String(parsed.length)} current events.` };
      }
    } catch {
      // fall through to the generic answer
    }
  }
  if (status === 400 && /Invalid Key/i.test(bodyText)) {
    return { ok: false, detail: 'The key was refused.' };
  }
  return { ok: false, detail: `Answered HTTP ${String(status)}.` };
}

/** Google answers HTTP 200 even for a bad key, so the body's status decides. */
export function classifyGeocodeResponse(json: unknown): ProbeResult {
  const body = asObject(json);
  const status = text(body.status);
  if (status === 'OK') return { ok: true, detail: 'Geocoding works.' };
  if (status === 'REQUEST_DENIED') {
    return {
      ok: false,
      detail: `Geocoding refused: ${text(body.error_message) ?? 'no reason given'}`,
    };
  }
  return { ok: false, detail: `Geocoding answered ${status ?? 'nothing readable'}.` };
}

export function classifyWeatherResponse(status: number, json: unknown): ProbeResult {
  const body = asObject(json);
  const condition = asObject(body.weatherCondition);
  if (status === 200 && body.weatherCondition !== undefined) {
    const description = text(asObject(condition.description).text) ?? 'no description';
    return { ok: true, detail: `Weather works (${description}).` };
  }
  const reason = text(asObject(body.error).message) ?? `HTTP ${String(status)}`;
  return { ok: false, detail: `Weather refused: ${reason}` };
}

export function classifyOpen511Response(status: number, json: unknown): ProbeResult {
  if (status === 200 && Array.isArray(asObject(json).events)) {
    return { ok: true, detail: 'DriveBC answered.' };
  }
  return { ok: false, detail: `DriveBC answered HTTP ${String(status)}.` };
}

export function classifySunResponse(json: unknown, zone: string): ProbeResult {
  const body = asObject(json);
  const status = text(body.status);
  const results = asObject(body.results);
  const sunrise = text(results.sunrise);
  const sunset = text(results.sunset);
  if (status === 'OK' && sunrise && sunset) {
    return {
      ok: true,
      detail: `Calgary today: sunrise ${formatWallTime(new Date(sunrise), zone)}, sunset ${formatWallTime(new Date(sunset), zone)}.`,
    };
  }
  return { ok: false, detail: `sunrise-sunset.org answered ${status ?? 'nothing readable'}.` };
}

export interface ProbeInput {
  readonly key?: string | undefined;
  readonly zone: string;
  readonly now: Date;
}

const CALGARY = { lat: 51.0447, lng: -114.0719 };

export const IBI_BASE: Record<'road_alberta' | 'road_saskatchewan' | 'road_manitoba', string> = {
  road_alberta: 'https://511.alberta.ca',
  road_saskatchewan: 'https://hotline.gov.sk.ca',
  road_manitoba: 'https://www.manitoba511.ca',
};

async function probeGoogle(key: string, fetchImpl: FetchLike): Promise<ProbeResult> {
  const k = encodeURIComponent(key);
  const geocode = await fetchText(
    `https://maps.googleapis.com/maps/api/geocode/json?address=Calgary%2C%20AB&key=${k}`,
    fetchImpl,
  );
  const weather = await fetchText(googleWeatherUrl(key, CALGARY), fetchImpl);
  const a = classifyGeocodeResponse(parseJson(geocode.body));
  const b = classifyWeatherResponse(weather.status, parseJson(weather.body));
  return { ok: a.ok && b.ok, detail: `${a.detail} ${b.detail}` };
}

export async function probeSource(
  source: ProbeSource,
  input: ProbeInput,
  fetchImpl: FetchLike = fetch,
): Promise<ProbeResult> {
  try {
    switch (source) {
      case 'google_maps':
        return await probeGoogle(input.key ?? '', fetchImpl);
      case 'road_alberta':
      case 'road_saskatchewan':
      case 'road_manitoba': {
        const url = `${IBI_BASE[source]}/api/v2/get/event?key=${encodeURIComponent(input.key ?? '')}&format=json`;
        const answer = await fetchText(url, fetchImpl);
        return classifyIbiResponse(answer.status, answer.body);
      }
      case 'road_bc': {
        const answer = await fetchText(
          'https://api.open511.gov.bc.ca/events?format=json&limit=1',
          fetchImpl,
        );
        return classifyOpen511Response(answer.status, parseJson(answer.body));
      }
      case 'sunrise_sunset': {
        const date = localDateIso(input.now, input.zone);
        const answer = await fetchText(sunriseSunsetUrl(CALGARY, date), fetchImpl);
        return classifySunResponse(parseJson(answer.body), input.zone);
      }
    }
  } catch (error: unknown) {
    if (error instanceof SourceUnreachableError) return { ok: false, detail: error.message };
    throw error;
  }
}
