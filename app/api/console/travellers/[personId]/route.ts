import { z } from 'zod';

import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { removeTraveller, updateTraveller } from '@/server/console/enrolment';
import { webDeps } from '@/server/web-deps';

/**
 * One Traveller: edit their details and emergency contact (PATCH), or remove
 * them (DELETE, which revokes consent and keeps the row). Admin only.
 */

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ personId: string }> };

const notFound = (): Response =>
  noStoreJson({ error: 'No such Traveller' }, 404);

export async function PATCH(request: Request, { params }: Params): Promise<Response> {
  const deps = await webDeps();
  const access = await consoleGate(request, deps.db, deps.clock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const id = z.uuid().safeParse((await params).personId);
  if (!id.success) return notFound();
  const raw = await readJson(request, z.unknown());
  if (raw instanceof Response) return raw;

  const outcome = await updateTraveller(deps, { companyId: access.companyId, personId: id.data, raw });
  switch (outcome.kind) {
    case 'updated':
      return noStoreJson({ updated: true });
    case 'invalid':
      return noStoreJson({ error: outcome.message }, 400);
    case 'not_found':
      return notFound();
    case 'conflict':
      return noStoreJson({ error: outcome.message }, 409);
  }
}

export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  const deps = await webDeps();
  const access = await consoleGate(request, deps.db, deps.clock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const id = z.uuid().safeParse((await params).personId);
  if (!id.success) return notFound();

  const outcome = await removeTraveller(deps, { companyId: access.companyId, personId: id.data });
  switch (outcome.kind) {
    case 'removed':
      return noStoreJson({ removed: true });
    case 'not_found':
      return notFound();
    case 'busy':
      return noStoreJson({ error: outcome.message }, 409);
  }
}
