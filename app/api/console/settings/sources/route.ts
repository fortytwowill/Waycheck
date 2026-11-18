import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { sourcesSummary } from '@/server/console/settings-summary';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { sealCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import {
  findCredential,
  upsertCredentialFields,
  type CredentialFields,
} from '@/server/db/repo/credential';

/**
 * Outside-service keys (Google Maps, the road-condition feeds) and the DriveBC
 * switch. Keys are sealed on the way in and never come back out: the summary
 * this returns holds booleans only.
 */

export const dynamic = 'force-dynamic';

const key = z
  .string()
  .trim()
  .min(8)
  .max(200)
  .regex(/^\S+$/, 'a key has no spaces');

const SourcesBody = z
  .object({
    googleMapsKey: key.optional(),
    roadAlbertaKey: key.optional(),
    roadSaskatchewanKey: key.optional(),
    roadManitobaKey: key.optional(),
    roadBcEnabled: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Nothing to save.');

export async function PUT(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const body = await readJson(request, SourcesBody);
  if (body instanceof Response) return body;

  const seal = (value: string | undefined, column: keyof CredentialFields): CredentialFields =>
    value ? { [column]: sealCredential(config, value) } : {};
  const fields: CredentialFields = {
    ...seal(body.googleMapsKey, 'googleMapsKeyEncrypted'),
    ...seal(body.roadAlbertaKey, 'roadAlbertaKeyEncrypted'),
    ...seal(body.roadSaskatchewanKey, 'roadSaskatchewanKeyEncrypted'),
    ...seal(body.roadManitobaKey, 'roadManitobaKeyEncrypted'),
    ...(body.roadBcEnabled === undefined ? {} : { roadBcEnabled: body.roadBcEnabled }),
  };

  await upsertCredentialFields(
    db,
    access.companyId,
    { ...fields, updatedBy: access.userId },
    systemClock.now(),
  );
  return noStoreJson(sourcesSummary(await findCredential(db, access.companyId)));
}
