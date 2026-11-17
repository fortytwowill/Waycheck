import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { MAX_JOURNEY_HOURS, MONITOR_NOTE_MAX_CHARS } from '@/server/config';
import { canActOnJourneys } from '@/server/console/access';
import { consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { extendArrival } from '@/server/console/journey-actions';
import { webContext } from '@/server/web-context';
import { formatWallTime } from '@/server/domain/parse-time';
import { webDeps } from '@/server/web-deps';

/**
 * A Monitor adds time to an underway Journey after agreeing a new arrival with
 * the Traveller (`SPEC.md` Journey lifecycle 8). The extension applies at once;
 * when it raises the Risk Score past the threshold an Approver is also asked.
 */

export const dynamic = 'force-dynamic';

const NOT_FOUND = { error: 'No such Journey' };
const Body = z.object({
  arrival: z.string().regex(/^\d{2}:\d{2}$/, 'Enter the new time as HH:MM, for example 18:30.'),
  reason: z.string().trim().min(1, 'Say why the Traveller needs more time.').max(MONITOR_NOTE_MAX_CHARS),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), { refusal: 'Adding time to a Journey is for Monitors and Admins' });
  if (access instanceof Response) return access;
  if (!canActOnJourneys(access.role)) {
    return noStoreJson({ error: 'Adding time to a Journey is for Monitors and Admins' }, 403);
  }

  const id = z.uuid().safeParse((await params).journeyId);
  if (!id.success) return noStoreJson(NOT_FOUND, 404);

  const body = await readJson(request, Body);
  if (body instanceof Response) return body;

  const outcome = await extendArrival(await webDeps(), {
    companyId: access.companyId,
    journeyId: id.data,
    userId: access.userId,
    arrivalText: body.arrival,
    reason: body.reason,
  });
  switch (outcome.kind) {
    case 'extended':
      return noStoreJson({
        newArrival: outcome.newArrival.toISOString(),
        riskScoreBefore: outcome.riskScoreBefore,
        riskScoreAfter: outcome.riskScoreAfter,
        checkInsAdded: outcome.checkInsAdded,
        approval: outcome.approval,
      }, 201);
    case 'bad_time': {
      const error = {
        unparseable: 'Enter the new time as HH:MM, for example 18:30.',
        not_later: `The new time must be later than ${formatWallTime(outcome.mustBeAfter, outcome.zone)} (${outcome.zone} time).`,
        too_long: `A Journey can last at most ${MAX_JOURNEY_HOURS} hours from its start.`,
      }[outcome.code];
      return noStoreJson({ error, code: outcome.code }, 400);
    }
    case 'not_found':
      return noStoreJson(NOT_FOUND, 404);
    case 'not_underway':
      return noStoreJson({ error: 'This Journey is no longer underway.' }, 409);
  }
}
