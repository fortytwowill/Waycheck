import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { consoleGate } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { readJourneyDetail } from '@/server/db/repo/journey-detail';
import { findEmergencyContactForJourney } from '@/server/db/repo/person';
import { buildJourneyTimeline } from '@/server/domain/journey-timeline';
import { OUTCOME_LABELS, reportOutcome } from '@/server/domain/report';

/**
 * One Journey's Timeline, for Monitors, Approvers and Admins of its own Company.
 * A Journey of another Company answers exactly like one that does not exist.
 */

export const dynamic = 'force-dynamic';


export async function GET(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), { refusal: 'Journey timelines are for Monitors, Approvers and Admins' });
  if (access instanceof Response) return access;

  const id = z.uuid().safeParse((await params).journeyId);
  const noSuchJourney = (): Response =>
    noStoreJson({ error: 'No such Journey' }, 404);
  if (!id.success) return noSuchJourney();
  const detail = await readJourneyDetail(db, id.data, access.companyId);
  if (!detail) return noSuchJourney();

  const { journey: j } = detail;
  const outcome = reportOutcome(j.state, j.closeReason);
  const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

  return noStoreJson({
    travellerName: j.travellerName,
    travellerPhone: j.travellerPhone,
    monitorName: j.monitorName,
    startPoint: j.startPoint,
    destination: j.destination,
    state: j.state,
    outcome,
    outcomeLabel: outcome ? OUTCOME_LABELS[outcome] : j.state,
    declaredAt: iso(j.declaredAt),
    startedAt: iso(j.startedAt),
    finalExpectedArrival: iso(j.finalExpectedArrival),
    endedAt: iso(j.endedAt),
    riskScore: j.riskScore,
    closedByName: j.closedByName,
    closeNote: j.closeNote,
    emergencyContact: await findEmergencyContactForJourney(db, id.data, access.companyId),
    timeline: buildJourneyTimeline(detail).map((e) => ({ ...e, at: e.at.toISOString() })),
  });
}
