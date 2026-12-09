import { runRoutesOffer } from '@/server/jobs/handlers/routes-offer';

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
