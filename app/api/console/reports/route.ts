import { systemClock } from '@/server/clock';
import { REPORT_TABLE_MAX_ROWS } from '@/server/config';
import { consoleGate } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { findCompanyById } from '@/server/db/repo/person';
import { readReportBounds, readReportJourneys } from '@/server/db/repo/report';
import { formatLocalDate } from '@/server/domain/parse-time';
import {
  OUTCOME_LABELS,
  parseReportPeriod,
  periodToRange,
  reportOutcome,
  reportTotals,
} from '@/server/domain/report';

/**
 * The Reports screen's data (`GLOSSARY.md`: Report): finished Journeys of the
 * caller's Company in a period, with totals and the newest rows. Behind the same
 * role gate as the Live Board, because every row carries a Traveller's name.
 */

export const dynamic = 'force-dynamic';

const BAD_PERIOD = 'Choose dates as YYYY-MM-DD, with the start on or before the end.';

export async function GET(request: Request): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), { refusal: 'Reports are for Monitors, Approvers and Admins' });
  if (access instanceof Response) return access;

  const url = new URL(request.url);
  const period = parseReportPeriod(url.searchParams.get('from'), url.searchParams.get('to'));
  const company = await findCompanyById(db, access.companyId);
  if (!period.ok) return noStoreJson({ error: BAD_PERIOD }, 400);
  if (!company) return noStoreJson({ error: 'No such Company' }, 404);

  const zone = company.timeZone;
  const [journeys, bounds] = await Promise.all([
    readReportJourneys(db, access.companyId, periodToRange(period.value, zone)),
    readReportBounds(db, access.companyId),
  ]);

  const rows = journeys.slice(0, REPORT_TABLE_MAX_ROWS).map((j) => {
    const outcome = reportOutcome(j.state, j.closeReason);
    return {
      journeyId: j.journeyId,
      declaredAt: j.declaredAt.toISOString(),
      travellerName: j.travellerName,
      startPoint: j.startPoint,
      destination: j.destination,
      outcome,
      outcomeLabel: outcome ? OUTCOME_LABELS[outcome] : j.state,
      checkInsTotal: j.checkInsTotal,
      checkInsConfirmed: j.checkInsConfirmed,
      checkInsFlagged: j.checkInsFlagged,
      extensionCount: j.extensionCount,
      riskScore: j.riskScore,
      endedAt: j.endedAt?.toISOString() ?? null,
    };
  });

  return noStoreJson({
    zone,
    period: period.value,
    bounds: bounds
      ? { earliest: formatLocalDate(bounds.earliest, zone), latest: formatLocalDate(bounds.latest, zone) }
      : { earliest: null, latest: null },
    totals: reportTotals(journeys),
    rows,
    totalRows: journeys.length,
  });
}
