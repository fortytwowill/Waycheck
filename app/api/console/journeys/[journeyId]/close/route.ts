import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { MONITOR_NOTE_MAX_CHARS } from '@/server/config';
import { canActOnJourneys } from '@/server/console/access';
import { consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { closeJourneyByMonitor } from '@/server/console/journey-actions';
import { webContext } from '@/server/web-context';
import { webDeps } from '@/server/web-deps';

/**
 * A Monitor closes a Journey after calling the Traveller and hearing they have
 * arrived. The written note is mandatory (`SPEC.md` Journey lifecycle 8) and is
 * kept on the Journey for the Report.
 */

export const dynamic = 'force-dynamic';

const NOT_FOUND = { error: 'No such Journey' };
const Body = z.object({ note: z.string().trim().min(1, 'Say what the Traveller told you.').max(MONITOR_NOTE_MAX_CHARS) });

export async function POST(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), { refusal: 'Closing a Journey is for Monitors and Admins' });
  if (access instanceof Response) return access;
  if (!canActOnJourneys(access.role)) {
    return noStoreJson({ error: 'Closing a Journey is for Monitors and Admins' }, 403);
  }

  const id = z.uuid().safeParse((await params).journeyId);
  if (!id.success) return noStoreJson(NOT_FOUND, 404);

  const body = await readJson(request, Body);
  if (body instanceof Response) return body;

  const outcome = await closeJourneyByMonitor(await webDeps(), {
    companyId: access.companyId,
    journeyId: id.data,
    userId: access.userId,
    note: body.note,
  });
  switch (outcome.kind) {
    case 'closed':
      return noStoreJson({ closed: true });
    case 'not_found':
      return noStoreJson(NOT_FOUND, 404);
    case 'not_underway':
      return noStoreJson({ error: 'This Journey is no longer underway.' }, 409);
  }
}
