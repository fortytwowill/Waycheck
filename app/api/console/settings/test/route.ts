import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { openCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import { findCredential } from '@/server/db/repo/credential';
import { authUser, company, type CompanyCredential } from '@/server/db/schema';
import { MailFailedError } from '@/server/mail/mailer';
import { createCompanyMailer } from '@/server/mail/company-mailer';
import { probeSource, type ProbeSource } from '@/server/sources/probes';

/**
 * "Test" buttons on the Settings page: probe the saved value against the real
 * service. Always answers 200 `{ ok, detail }` once the probe ran; a refused
 * key is a result, not a server error. Never echoes a key or a URL.
 */

export const dynamic = 'force-dynamic';

const TestBody = z.object({
  source: z.enum([
    'email',
    'google_maps',
    'road_alberta',
    'road_saskatchewan',
    'road_manitoba',
    'road_bc',
    'sunrise_sunset',
  ]),
});

const KEY_COLUMN: Partial<Record<ProbeSource, keyof CompanyCredential>> = {
  google_maps: 'googleMapsKeyEncrypted',
  road_alberta: 'roadAlbertaKeyEncrypted',
  road_saskatchewan: 'roadSaskatchewanKeyEncrypted',
  road_manitoba: 'roadManitobaKeyEncrypted',
};

export async function POST(request: Request): Promise<Response> {
  const { config, db, log } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const body = await readJson(request, TestBody);
  if (body instanceof Response) return body;

  const [owner] = await db.select().from(company).where(eq(company.id, access.companyId));
  const credential = await findCredential(db, access.companyId);

  if (body.source === 'email') {
    const sealedKey = credential?.resendApiKeyEncrypted;
    const from = credential?.resendFrom;
    if (!sealedKey || !from) {
      return noStoreJson({ ok: false, detail: 'Save a Resend key and From address first.' });
    }
    const [user] = await db.select().from(authUser).where(eq(authUser.id, access.userId));
    if (!user) return noStoreJson({ ok: false, detail: 'Your sign-in has no email address.' });
    const mailer = createCompanyMailer({ apiKey: openCredential(config, sealedKey), from }, log);
    try {
      await mailer.send({
        to: user.email,
        subject: 'Waycheck test email',
        text: `This test was sent with ${owner?.name ?? 'your Company'}'s Resend key from ${from}. Undelivered Alerts and sign-in links never use this key.`,
      });
    } catch (error: unknown) {
      if (!(error instanceof MailFailedError)) throw error;
      log.info('source test', { source: 'email', ok: false });
      return noStoreJson({ ok: false, detail: error.message });
    }
    log.info('source test', { source: 'email', ok: true });
    return noStoreJson({ ok: true, detail: `Sent to ${user.email}.` });
  }

  let key: string | undefined;
  const column = KEY_COLUMN[body.source];
  if (column) {
    const sealed = credential?.[column];
    if (typeof sealed !== 'string' || sealed === '') {
      return noStoreJson({ ok: false, detail: 'No key is saved yet.' });
    }
    key = openCredential(config, sealed);
  }

  const result = await probeSource(body.source, {
    key,
    zone: owner?.timeZone ?? 'America/Edmonton',
    now: systemClock.now(),
  });
  log.info('source test', { source: body.source, ok: result.ok });
  return noStoreJson(result);
}
