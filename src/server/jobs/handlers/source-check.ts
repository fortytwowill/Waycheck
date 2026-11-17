import { openCredential } from '../../crypto/credentials';
import { findCredential } from '../../db/repo/credential';
import { findById } from '../../db/repo/journey';
import { findCompanyById } from '../../db/repo/person';
import { saveSourceCheck } from '../../db/repo/source-check';
import type { Deps } from '../../deps';
import type { SourceCheckResult } from '../../domain/source-check';
import { checkSources } from '../../sources/check';
import type { FetchLike } from '../../sources/http';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * Asks the outside sources about a declared Journey and stores the answers for
 * audit (`docs/adr/0011`). It never touches the Risk Score or the Journey: the
 * Monitor compares what the sources said with what the Traveller texted in the
 * risk evaluation dialog.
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
  const { startPoint, destination, plannedDeparture, expectedArrival } = current;
  if (!startPoint || !destination || !plannedDeparture || !expectedArrival) {
    throw new Error(`sources.check: Journey ${journeyId} has no declaration to check`);
  }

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

  const checked = await checkSources(
    {
      startPoint,
      destination,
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
    places: unreadable.includes('google')
      ? {
          start: { ...checked.places.start, detail: UNREADABLE_KEY },
          destination: { ...checked.places.destination, detail: UNREADABLE_KEY },
        }
      : checked.places,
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

  await saveSourceCheck(deps.db, journeyId, result, deps.clock.now());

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
