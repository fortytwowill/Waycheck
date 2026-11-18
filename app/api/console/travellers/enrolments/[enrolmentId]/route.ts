import { z } from 'zod';

import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { cancelEnrolment, decideEnrolment } from '@/server/console/enrolment';
import { webDeps } from '@/server/web-deps';

/**
 * One invitation: approve or reject what the person sent (POST), or cancel an
 * invitation they have not answered (DELETE). Admin only.
 */

export const dynamic = 'force-dynamic';

const Decision = z.object({ decision: z.enum(['approve', 'reject']) });

type Params = { params: Promise<{ enrolmentId: string }> };

const notFound = (): Response =>
  noStoreJson({ error: 'No such enrolment' }, 404);

export async function POST(request: Request, { params }: Params): Promise<Response> {
  const deps = await webDeps();
  const access = await consoleGate(request, deps.db, deps.clock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const id = z.uuid().safeParse((await params).enrolmentId);
  if (!id.success) return notFound();
  const body = await readJson(request, Decision);
  if (body instanceof Response) return body;

  const outcome = await decideEnrolment(deps, {
    companyId: access.companyId,
    userId: access.userId,
    enrolmentId: id.data,
    decision: body.decision,
  });
  switch (outcome.kind) {
    case 'approved':
      return noStoreJson({ approved: true, emailSent: outcome.emailSent });
    case 'rejected':
      return noStoreJson({ rejected: true });
    case 'not_found':
      return notFound();
    case 'not_pending':
      return noStoreJson({ error: 'This enrolment has already been decided.' }, 409);
    case 'conflict':
      return noStoreJson({ error: outcome.message }, 409);
  }
}

export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  const deps = await webDeps();
  const access = await consoleGate(request, deps.db, deps.clock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const id = z.uuid().safeParse((await params).enrolmentId);
  if (!id.success) return notFound();

  const outcome = await cancelEnrolment(deps, { companyId: access.companyId, enrolmentId: id.data });
  switch (outcome.kind) {
    case 'cancelled':
      return noStoreJson({ cancelled: true });
    case 'not_found':
      return notFound();
    case 'not_pending':
      return noStoreJson({ error: 'Only an unanswered invitation can be cancelled.' }, 409);
  }
}
