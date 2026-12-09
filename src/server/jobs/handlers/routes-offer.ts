import { addMinutes } from '../../clock';
import { openCredential } from '../../crypto/credentials';
import type { Executor } from '../../db/client';
import { findCredential } from '../../db/repo/credential';
import { findById, saveRouteOffer, transitionJourney } from '../../db/repo/journey';
import { findCompanyById } from '../../db/repo/person';
import type { Journey } from '../../db/schema';
import type { Deps } from '../../deps';
import { journeyClosed, routeQuestion, routesTooLong } from '../../domain/messages';
import { routeFit, type RouteOffer } from '../../domain/route';
import { enqueueAll, queueText } from '../../outbox';
import type { FetchLike } from '../../sources/http';
import { offerRoutes, type OfferResult } from '../../sources/routes';
import { QUEUE_PAYLOADS, type PendingJob } from '../queues';

/**
 * Looks up the Routes once the departure is known and offers them as a numbered
 * list (`docs/adr/0014`). Only Routes that fit in one day and within
 * MAX_JOURNEY_HOURS are kept. When none is left the Journey is cancelled: an
 * arrival nobody can hold to must not be watched.
 *
 * The Google call happens outside the transaction. Safety invariant 3: the
 * Journey is re-read inside it, and the offer is written conditionally, so a job
 * that runs twice offers one list.
 */

const UNREADABLE_KEY = 'The saved key could not be opened on this server.';

async function offerFor(
  deps: Deps,
  companyId: string,
  startPoint: string,
  destination: string,
  fetchImpl: FetchLike,
): Promise<OfferResult> {
  const credential = await findCredential(deps.db, companyId);
  let key: string | undefined;
  if (credential?.googleMapsKeyEncrypted) {
    try {
      key = openCredential(deps.config, credential.googleMapsKeyEncrypted);
    } catch (error: unknown) {
      deps.log.warn('routes.offer: the saved Google Maps key could not be opened', { error });
      return { ok: false, detail: UNREADABLE_KEY };
    }
  }
  return offerRoutes({ startPoint, destination, key, provider: deps.config.mapsProvider }, fetchImpl);
}

/** The offer with only the Routes that fit, or undefined when none does. */
function fittingOffer(offer: RouteOffer, departure: Date, zone: string): RouteOffer | undefined {
  const routes = offer.routes.filter((route) => routeFit(departure, route, zone) === 'ok');
  return routes.length === 0 ? undefined : { ...offer, routes };
}

async function queueRouteList(
  tx: Executor,
  jobs: PendingJob[],
  row: Journey,
  offer: RouteOffer,
  destination: string,
  zone: string,
  idleMin: number,
  now: Date,
): Promise<void> {
  if (!row.plannedDeparture) throw new Error(`routes.offer: Journey ${row.id} has no departure`);
  await queueText(
    tx,
    jobs,
    {
      companyId: row.companyId,
      personId: row.travellerId,
      journeyId: row.id,
      purpose: 'declaration_question',
      body: routeQuestion({ destination, departure: row.plannedDeparture, routes: offer.routes, zone }),
      dedupeKey: `route_offer:${row.id}`,
    },
    now,
  );
  // The Traveller is answering again, so the idle clock starts over as the other questions do.
  jobs.push({
    queue: 'declaration.expire',
    payload: { journeyId: row.id },
    options: { startAfter: addMinutes(now, idleMin) },
  });
}

async function cancelNoRoute(
  tx: Executor,
  jobs: PendingJob[],
  row: Journey,
  body: string,
  now: Date,
): Promise<void> {
  await transitionJourney(tx, row, 'cancelled', { closeReason: 'no_routes' }, now);
  await queueText(
    tx,
    jobs,
    {
      companyId: row.companyId,
      personId: row.travellerId,
      journeyId: row.id,
      purpose: 'journey_cancelled',
      body,
      dedupeKey: `journey_cancelled:${row.id}`,
    },
    now,
  );
}

export async function runRoutesOffer(
  deps: Deps,
  payload: unknown,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['routes.offer'].parse(payload);
  const log = deps.log.child({ journeyId });
  const now = deps.clock.now();

  const current = await findById(deps.db, journeyId);
  if (!current) throw new Error(`routes.offer: Journey ${journeyId} does not exist`);
  if (current.state !== 'declaring' || current.declarationStep !== 'route' || current.routeOffer) {
    log.debug('routes.offer: the Journey is no longer waiting for its Route');
    return;
  }
  const { startPoint, destination, plannedDeparture } = current;
  if (!startPoint || !destination || !plannedDeparture) {
    throw new Error(`routes.offer: Journey ${journeyId} has no departure to route`);
  }

  const company = await findCompanyById(deps.db, current.companyId);
  if (!company) throw new Error(`routes.offer: Company ${current.companyId} does not exist`);

  const offered = await offerFor(deps, current.companyId, startPoint, destination, fetchImpl);
  const offer = offered.ok ? fittingOffer(offered.offer, plannedDeparture, company.timeZone) : undefined;
  const jobs: PendingJob[] = [];

  await deps.db.transaction(async (tx) => {
    const latest = await findById(tx, journeyId);
    if (!latest || latest.state !== 'declaring' || latest.declarationStep !== 'route' || latest.routeOffer) {
      return;
    }
    if (offer) {
      const saved = await saveRouteOffer(tx, journeyId, offer, now);
      if (saved) {
        await queueRouteList(tx, jobs, saved, offer, destination, company.timeZone, deps.config.declarationIdleMin, now);
      }
      return;
    }
    const tooLong = offered.ok;
    await cancelNoRoute(
      tx,
      jobs,
      latest,
      tooLong ? routesTooLong({ destination }) : journeyClosed('no_routes'),
      now,
    );
    log.warn('routes.offer: the Journey was cancelled, no Route can be declared', {
      detail: offered.ok ? 'no Route fits in one day' : offered.detail,
    });
  });

  await enqueueAll(deps.enqueue, jobs);
}
