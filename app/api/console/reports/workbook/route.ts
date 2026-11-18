import { systemClock } from '@/server/clock';
import { consoleGate } from '@/server/console/api';
import { NO_STORE, noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { findCompanyById } from '@/server/db/repo/person';
import {
  readOutagesInRange,
  readReportCheckIns,
  readReportExtensions,
  readReportJourneys,
  readReportMessages,
} from '@/server/db/repo/report';
import { parseReportPeriod, periodToRange } from '@/server/domain/report';
import { buildReportWorkbook } from '@/server/domain/report-workbook';
import { workbookToXlsx, XLSX_CONTENT_TYPE } from '@/server/xlsx';

/**
 * The Report as an Excel workbook: every finished Journey of the caller's
 * Company in the period, with its Check-ins, texts and calls, Arrival
 * Extensions and the platform outages that overlapped. Full phone numbers are
 * included, as on the Live Board; the sensitive health answers never are.
 */

export const dynamic = 'force-dynamic';


export async function GET(request: Request): Promise<Response> {
  const { db } = webContext();
  const now = systemClock.now();
  const access = await consoleGate(request, db, now, { refusal: 'Reports are for Monitors, Approvers and Admins' });
  if (access instanceof Response) return access;

  const url = new URL(request.url);
  const period = parseReportPeriod(url.searchParams.get('from'), url.searchParams.get('to'));
  if (!period.ok) {
    return noStoreJson({ error: 'Choose dates as YYYY-MM-DD, with the start on or before the end.' }, 400);
  }
  const company = await findCompanyById(db, access.companyId);
  if (!company) return noStoreJson({ error: 'No such Company' }, 404);

  const range = periodToRange(period.value, company.timeZone);
  const [journeys, checkIns, messages, extensions, outages] = await Promise.all([
    readReportJourneys(db, access.companyId, range),
    readReportCheckIns(db, access.companyId, range),
    readReportMessages(db, access.companyId, range),
    readReportExtensions(db, access.companyId, range),
    readOutagesInRange(db, range),
  ]);

  const buffer = await workbookToXlsx(
    buildReportWorkbook({
      companyName: company.name,
      zone: company.timeZone,
      period: period.value,
      generatedAt: now,
      journeys,
      checkIns,
      messages,
      extensions,
      outages,
    }),
  );

  const name = `waycheck-report-${period.value.from ?? 'all'}_${period.value.to ?? 'all'}.xlsx`;
  return new Response(new Uint8Array(buffer), {
    headers: {
      ...NO_STORE,
      'Content-Type': XLSX_CONTENT_TYPE,
      'Content-Disposition': `attachment; filename="${name}"`,
    },
  });
}
