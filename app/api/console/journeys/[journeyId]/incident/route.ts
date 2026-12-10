import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { MONITOR_NOTE_MAX_CHARS } from '@/server/config';
import { canActOnJourneys } from '@/server/console/access';
import { consoleGate, readJson } from '@/server/console/api';
import { resolveIncidentByMonitor } from '@/server/console/incident-actions';
import { webContext } from '@/server/web-context';
import { webDeps } from '@/server/web-deps';
import { noStoreJson } from '@/server/web-response';

/**
 * A Monitor resolves an open Incident (`docs/adr/0015`): `resume` lets the Journey
 * run on, `close` ends it. Either way the written note is mandatory and kept on the
 * Incident for the record.
 */

export const dynamic = 'force-dynamic';

const NOT_FOUND = { error: 'No such Journey' };
const Body = z.object({
  note: z.string().trim().min(1, 'Say what the Traveller told you.').max(MONITOR_NOTE_MAX_CHARS),
  outcome: z.enum(['resume', 'close']),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ journeyId: string }> },
): Promise<Response> {
  const { db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), {
    refusal: 'Resolving an Incident is for Monitors and Admins',
  });
  if (access instanceof Response) return access;
  if (!canActOnJourneys(access.role)) {
    return noStoreJson({ error: 'Resolving an Incident is for Monitors and Admins' }, 403);
  }

  const id = z.uuid().safeParse((await params).journeyId);
  if (!id.success) return noStoreJson(NOT_FOUND, 404);

  const body = await readJson(request, Body);
  if (body instanceof Response) return body;

  const outcome = await resolveIncidentByMonitor(await webDeps(), {
    companyId: access.companyId,
    journeyId: id.data,
    userId: access.userId,
    note: body.note,
    outcome: body.outcome,
  });
  switch (outcome.kind) {
    case 'resumed':
      return noStoreJson({ resolved: true, outcome: 'resumed', skipped: outcome.skipped });
    case 'closed':
      return noStoreJson({ resolved: true, outcome: 'closed' });
    case 'not_found':
      return noStoreJson(NOT_FOUND, 404);
    case 'no_open_incident':
      return noStoreJson({ error: 'This Journey has no open Incident.' }, 409);
    case 'not_underway':
      return noStoreJson({ error: 'This Journey is no longer underway.' }, 409);
  }
}
