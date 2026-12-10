import { findById } from '@/server/db/repo/journey';
import { MS_PER_HOUR } from '@/server/clock';
import { runRoutesOffer } from '@/server/jobs/handlers/routes-offer';
import { runSourceCheck } from '@/server/jobs/handlers/source-check';

import type { Harness } from './harness';

/**
 * Looks up the numbered Routes for a Journey waiting on its Route choice, as the
 * worker's `routes.offer` job does. The harness runs the fake maps provider, so
 * the Routes are the fixed test offer: 3 h, 3 h 30 min and 1 h 30 min from a
 * 14:30 departure, arriving 17:30, 18:00 and 16:00.
 */
export async function offerRoutes(harness: Harness, journeyId: string): Promise<void> {
  await runRoutesOffer(harness.deps, { journeyId });
}

/**
 * Answers the sun lookup with one window for both ends of the drive. Every other
 * host is refused, so the weather and road sources are recorded as unreachable.
 */
export function sunFetch(window: { readonly sunrise: Date; readonly sunset: Date }): typeof fetch {
  return (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.host !== 'api.sunrise-sunset.org') {
      return Promise.reject(new TypeError(`no stub for ${url.host}`));
    }
    return Promise.resolve(
      Response.json({
        status: 'OK',
        results: { sunrise: window.sunrise.toISOString(), sunset: window.sunset.toISOString() },
      }),
    );
  };
}

/**
 * Runs the `sources.check` job for a declared Journey with daylight that covers
 * the whole drive, so the Journey needs no Approval unless a test says otherwise.
 */
export async function checkSourcesInDaylight(harness: Harness, journeyId: string): Promise<void> {
  const row = await findById(harness.db, journeyId);
  if (!row?.plannedDeparture || !row.expectedArrival) {
    throw new Error(`Journey ${journeyId} has no declared times to check`);
  }
  const window = {
    sunrise: new Date(row.plannedDeparture.getTime() - 6 * MS_PER_HOUR),
    sunset: new Date(row.expectedArrival.getTime() + 6 * MS_PER_HOUR),
  };
  await runSourceCheck(harness.deps, { journeyId }, sunFetch(window));
}
