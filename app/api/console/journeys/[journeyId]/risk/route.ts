import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { RISK_SCORE_THRESHOLD_DEFAULT } from '@/server/config';
import { consoleGate } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { findDeclaredCondition } from '@/server/db/repo/declared-condition';
import { findById } from '@/server/db/repo/journey';
import { findCompanyById, findPersonById } from '@/server/db/repo/person';
import { findSourceCheck } from '@/server/db/repo/source-check';
import { buildRiskEvaluation } from '@/server/domain/risk-evaluation';
import { SourceCheckResultSchema, type SourceCheckResult } from '@/server/domain/source-check';

/**
 * One Traveller's risk evaluation (`docs/adr/0011`), for Monitors, Approvers and
 * Admins of the Journey's own Company. It carries where the Traveller is going
 * and what they said about their health, so it is behind the same role gate as
 * the board. A Journey of another Company answers exactly like one that does
 * not exist.
 */

export const dynamic = 'force-dynamic';

const NOT_FOUND = { error: 'No such Journey' };

export async function GET(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db, log } = webContext();
  const now = systemClock.now();

  const access = await consoleGate(request, db, now, { refusal: 'Risk evaluations are for Monitors, Approvers and Admins' });
  if (access instanceof Response) return access;

  const id = z.uuid().safeParse((await params).journeyId);
  const journey = id.success ? await findById(db, id.data) : undefined;
  if (!journey || journey.companyId !== access.companyId) {
    return noStoreJson(NOT_FOUND, 404);
  }

  const [traveller, condition, company, stored] = await Promise.all([
    findPersonById(db, journey.companyId, journey.travellerId),
    findDeclaredCondition(db, journey.id),
    findCompanyById(db, journey.companyId),
    findSourceCheck(db, journey.id),
  ]);
  if (!traveller || !company) {
    return noStoreJson(NOT_FOUND, 404);
  }

  let sources: { checkedAt: Date; result: SourceCheckResult } | null = null;
  if (stored) {
    const parsed = SourceCheckResultSchema.safeParse(stored.result);
    if (parsed.success) {
      sources = { checkedAt: stored.checkedAt, result: parsed.data };
    } else {
      // Invariant 1: a stored check nobody can read is a fault to find later,
      // not a reason to hide the Traveller's own answers.
      log.error(
        'risk evaluation: the stored source check could not be read',
        { journeyId: journey.id },
      );
    }
  }

  const evaluation = buildRiskEvaluation({
    zone: company.timeZone,
    // After an Arrival Extension the score counts the longer Journey, so the
    // "Journey length" row must show that length, from the real start.
    departure: journey.arrivalExtendedTo ? journey.startedAt : journey.plannedDeparture,
    arrival: journey.arrivalExtendedTo ?? journey.expectedArrival,
    answers: {
      minutesSlept: condition?.minutesSlept ?? null,
      physicalCondition: condition?.physicalCondition ?? null,
      mentalCondition: condition?.mentalCondition ?? null,
      declaredWeather: journey.declaredWeather,
      declaredWeatherNote: journey.declaredWeatherNote,
      declaredRoad: journey.declaredRoad,
      declaredRoadNote: journey.declaredRoadNote,
      nightTravel: journey.nightTravel,
      phoneCoverage: journey.phoneCoverage,
    },
    sources,
  });

  return noStoreJson({
    travellerName: traveller.name,
    startPoint: journey.startPoint,
    destination: journey.destination,
    riskScore: journey.riskScore,
    threshold: RISK_SCORE_THRESHOLD_DEFAULT,
    checkedAt: evaluation.checkedAt,
    rows: evaluation.rows,
  });
}
