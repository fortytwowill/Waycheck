import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { acknowledgeFlaggedCheckIns } from '@/server/console/check-in-actions';
import { canActOnJourneys } from '@/server/console/access';
import { consoleGate } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { webDeps } from '@/server/web-deps';

/**
 * A Monitor says they are calling about this Journey's flagged Check-ins. The
 * route is keyed by Journey, like close and add-time, because the Live Board
 * row is per Journey.
 */

export const dynamic = 'force-dynamic';

const NOT_FOUND = { error: 'No such Journey' };

export async function POST(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), {
    refusal: 'Acknowledging a Check-in is for Monitors and Admins',
  });
  if (access instanceof Response) return access;
  if (!canActOnJourneys(access.role)) {
    return noStoreJson({ error: 'Acknowledging a Check-in is for Monitors and Admins' }, 403);
  }

  const id = z.uuid().safeParse((await params).journeyId);
  if (!id.success) return noStoreJson(NOT_FOUND, 404);

  const outcome = await acknowledgeFlaggedCheckIns(await webDeps(), {
    companyId: access.companyId,
    journeyId: id.data,
    userId: access.userId,
  });
  switch (outcome.kind) {
    case 'acknowledged':
      return noStoreJson({ acknowledged: outcome.count });
    case 'already_acknowledged':
      return noStoreJson({ acknowledged: 0, alreadyAcknowledged: true });
    case 'nothing_flagged':
      return noStoreJson({ error: 'Nothing is flagged on this Journey.' }, 409);
    case 'changed':
      return noStoreJson({ error: 'A Check-in changed just now. Reload and try again.' }, 409);
    case 'not_found':
      return noStoreJson(NOT_FOUND, 404);
    case 'not_underway':
      return noStoreJson({ error: 'This Journey is no longer underway.' }, 409);
  }
}
