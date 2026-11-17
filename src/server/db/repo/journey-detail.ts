import { sql } from 'drizzle-orm';

import type { JourneyDetail } from '../../domain/journey-timeline';
import type { Executor } from '../client';
import { readCheckInsFor, readExtensionsFor, readMessagesFor, selectJourneySummaries } from './report';
import { findCompanyById } from './person';

/**
 * Everything the Timeline dialog needs for one Journey of one Company, in any
 * state. A Journey of another Company is `undefined`, exactly as a missing one.
 */
export async function readJourneyDetail(
  exec: Executor,
  journeyId: string,
  companyId: string,
): Promise<JourneyDetail | undefined> {
  const scope = sql`j.id = ${journeyId} and j.company_id = ${companyId}`;
  const [summaries, company] = await Promise.all([
    selectJourneySummaries(exec, scope),
    findCompanyById(exec, companyId),
  ]);
  const journey = summaries[0];
  if (!journey || !company) return undefined;

  const [checkIns, extensions, messages] = await Promise.all([
    readCheckInsFor(exec, scope),
    readExtensionsFor(exec, scope),
    readMessagesFor(exec, scope),
  ]);
  return { journey, zone: company.timeZone, checkIns, extensions, messages };
}
