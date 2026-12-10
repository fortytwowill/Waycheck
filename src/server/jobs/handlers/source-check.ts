import { reasonsToApprove, requestDepartureApproval } from '../../approval-flow';
import { enqueueAll } from '../../outbox';
import { openCredential } from '../../crypto/credentials';
import { findCredential } from '../../db/repo/credential';
import { findById } from '../../db/repo/journey';
import { findCompanyById } from '../../db/repo/person';
import { saveSourceCheck } from '../../db/repo/source-check';
import type { Deps } from '../../deps';
import { decodePolyline, RouteOfferSchema } from '../../domain/route';
import type { SourceCheckResult } from '../../domain/source-check';
import { checkSources } from '../../sources/check';
import type { FetchLike } from '../../sources/http';
import { QUEUE_PAYLOADS, type PendingJob } from '../queues';

/**
 * Asks the outside sources about a declared Journey and stores the answers for
 * audit (`docs/adr/0011`). The places and the Route were settled when the
 * Traveller chose one of the numbered Routes (`docs/adr/0014`); this job checks
 * weather, daylight and road events along that Route. It never touches the Risk
 * Score or the Journey: the Monitor compares what the sources said with what the
 * Traveller texted in the risk evaluation dialog.
 *
 * A source that fails is recorded as a failure in the stored result, so this job
 * completes. It throws only when the Journey itself cannot be checked.
 */

const UNREADABLE_KEY = 'The saved key could not be opened on this server.';

type KeyedSource = 'google' | 'road_alberta' | 'road_saskatchewan' | 'road_manitoba';

export async function runSourceCheck(
  deps: Deps,
  payload: unknown,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['sources.check'].parse(payload);
  const log = deps.log.child({ journeyId });

  const current = await findById(deps.db, journeyId);
  if (!current) throw new Error(`sources.check: Journey ${journeyId} does not exist`);
  const { startPoint, destination, plannedDeparture, expectedArrival, routeOffer, routeChoice } =
    current;
  if (!startPoint || !destination || !plannedDeparture || !expectedArrival) {
    throw new Error(`sources.check: Journey ${journeyId} has no declaration to check`);
  }
  const offer = routeOffer ? RouteOfferSchema.parse(routeOffer) : undefined;
  const chosen = offer && routeChoice ? offer.routes[routeChoice - 1] : undefined;
  if (!offer || !chosen) throw new Error(`sources.check: Journey ${journeyId} has no chosen Route`);

  const company = await findCompanyById(deps.db, current.companyId);
  if (!company) throw new Error(`sources.check: Company ${current.companyId} does not exist`);
  const credential = await findCredential(deps.db, current.companyId);

  const opened: Partial<Record<KeyedSource, string>> = {};
  const unreadable: KeyedSource[] = [];
  const sealed: readonly (readonly [KeyedSource, string | null | undefined])[] = [
    ['google', credential?.googleMapsKeyEncrypted],
    ['road_alberta', credential?.roadAlbertaKeyEncrypted],
    ['road_saskatchewan', credential?.roadSaskatchewanKeyEncrypted],
    ['road_manitoba', credential?.roadManitobaKeyEncrypted],
  ];
  for (const [source, value] of sealed) {
    if (!value) continue;
    try {
      opened[source] = openCredential(deps.config, value);
    } catch (error: unknown) {
      // Invariant 1: a key that cannot be opened is a fault to read afterwards.
      unreadable.push(source);
      log.warn('sources.check: a saved key could not be opened', { source, error });
    }
  }

  // The places come from the offer the Traveller chose from, so they are not looked up again.
  const path = chosen.polyline
    ? decodePolyline(chosen.polyline)
    : [offer.places.start, offer.places.destination];
  const checked = await checkSources(
    {
      places: {
        start: { ok: true, detail: '', query: startPoint, ...offer.places.start },
        destination: { ok: true, detail: '', query: destination, ...offer.places.destination },
      },
      route: {
        ok: true,
        detail: '',
        durationSec: chosen.durationSec,
        distanceKm: chosen.distanceKm,
      },
      path,
      departure: plannedDeparture,
      arrival: expectedArrival,
      zone: company.timeZone,
      keys: {
        google: opened.google,
        road_alberta: opened.road_alberta,
        road_saskatchewan: opened.road_saskatchewan,
        road_manitoba: opened.road_manitoba,
        roadBcEnabled: credential?.roadBcEnabled ?? false,
      },
    },
    fetchImpl,
  );

  // A key that exists but cannot be opened is not "no key saved": say so.
  const result: SourceCheckResult = {
    ...checked,
    roads: {
      ...checked.roads,
      feeds: [
        ...checked.roads.feeds,
        ...unreadable.flatMap((source) =>
          source === 'google' ? [] : [{ source, ok: false, detail: UNREADABLE_KEY }],
        ),
      ],
    },
  };

  await saveAndDecide(deps, journeyId, result);

  const outcomes = [
    result.places.start,
    result.places.destination,
    result.weather.start,
    result.weather.destination,
    result.daylight.start,
    result.daylight.destination,
    result.route,
    ...result.roads.feeds,
  ];
  log.info('sources checked', { failed: outcomes.filter((outcome) => !outcome.ok).length });
}

/**
 * Stores the check and, when the Journey as it stands needs Approval before START,
 * opens it (SPEC.md Journey lifecycle 4). Reads the Journey again inside the
 * transaction: it may have moved on while the sources answered.
 */
async function saveAndDecide(deps: Deps, journeyId: string, result: SourceCheckResult): Promise<void> {
  const now = deps.clock.now();
  const log = deps.log.child({ journeyId });
  const jobs: PendingJob[] = [];
  await deps.db.transaction(async (tx) => {
    await saveSourceCheck(tx, journeyId, result, now);
    const latest = await findById(tx, journeyId);
    if (latest?.state !== 'ready') return;
    const departure = latest.plannedDeparture;
    const arrival = latest.expectedArrival;
    if (!departure || !arrival) {
      throw new Error(`sources.check: ready Journey ${journeyId} has no declared times`);
    }
    const reasons = reasonsToApprove(latest, result.daylight, { departure, arrival });
    if (reasons.length > 0) {
      await requestDepartureApproval({ exec: tx, jobs, now, config: deps.config, log }, latest, {
        departure,
        arrival,
        reasons,
      });
    }
  });
  await enqueueAll(deps.enqueue, jobs);
}
