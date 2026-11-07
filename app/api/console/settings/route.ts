import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import {
  resolveSettingsAccess,
  sessionTokenFromCookieHeader,
  type SettingsAccess,
} from '@/server/console/access';
import { sealCredential } from '@/server/crypto/credentials';
import { getDb } from '@/server/db/client';
import { findCredential, upsertCredential } from '@/server/db/repo/credential';
import {
  appendFallback,
  findFallbacks,
  removeFallback,
  reorderFallbacks,
} from '@/server/db/repo/person';
import { person } from '@/server/db/schema';

/**
 * Admin-only Company configuration (`docs/adr/0001` + `SPEC.md` Company
 * configuration): the Twilio credential is sealed at rest with
 * `WAYCHECK_CREDENTIALS_KEY` and never rendered back after saving; the
 * Fallback contact list is the ordered ladder the escalation walks. Monitors
 * are refused — configuration is an Admin-and-owner surface.
 */

export const dynamic = 'force-dynamic';

const CredentialsBody = z.object({
  twilioAccountSid: z.string().regex(/^AC[0-9a-zA-Z]{32}$/, 'must be a Twilio Account SID (AC…)'),
  twilioAuthToken: z.string().min(16).max(64),
  twilioFromNumber: z.string().regex(/^\+[1-9]\d{7,14}$/, 'must be E.164 (+15551234567)'),
});

const FallbackBody = z.object({
  name: z.string().trim().min(2).max(100),
  phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'phone must be E.164 (+15551234567)'),
});

const ReorderBody = z.object({ order: z.array(z.string().uuid()).min(1) });

type Session = ReturnType<typeof getDb>['db'];

async function accessFor(request: Request, db: Session): Promise<SettingsAccess> {
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  return resolveSettingsAccess(db, token, systemClock.now());
}

function denialStatus(reason: Extract<SettingsAccess, { allowed: false }>): number {
  return reason.reason === 'no_session' || reason.reason === 'expired' ? 401 : 403;
}

export async function GET(request: Request): Promise<Response> {
  const config = getConfig();
  const { db } = getDb(config.databaseUrl);
  const access = await accessFor(request, db);
  if (!access.allowed) {
    return Response.json(
      { error: 'Settings are for Admins and owners', reason: access.reason },
      { status: denialStatus(access), headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const credential = await findCredential(db, access.companyId);
  const fallbacks = await findFallbacks(db, access.companyId);
  const people = await db
    .select({ id: person.id, name: person.name, phone: person.phone, role: person.role })
    .from(person)
    .where(eq(person.companyId, access.companyId))
    .orderBy(asc(person.name));

  return Response.json(
    {
      credentials: credential
        ? {
            configured: true,
            twilioAccountSid: credential.twilioAccountSid,
            twilioFromNumber: credential.twilioFromNumber,
            updatedAt: credential.updatedAt,
          }
        : { configured: false },
      fallbacks,
      people,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function PUT(request: Request): Promise<Response> {
  const config = getConfig();
  const { db } = getDb(config.databaseUrl);
  const access = await accessFor(request, db);
  if (!access.allowed) {
    return Response.json(
      { error: 'Settings are for Admins and owners', reason: access.reason },
      { status: denialStatus(access), headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let body: z.infer<typeof CredentialsBody>;
  try {
    body = CredentialsBody.parse(await request.json());
  } catch (error: unknown) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'invalid credentials' },
      { status: 400 },
    );
  }

  const now = systemClock.now();
  await upsertCredential(
    db,
    access.companyId,
    {
      twilioAccountSid: body.twilioAccountSid,
      // Sealed before it touches a row; the plaintext never persists.
      twilioAuthTokenEncrypted: sealCredential(config, body.twilioAuthToken),
      twilioFromNumber: body.twilioFromNumber,
      updatedBy: access.userId,
    },
    now,
  );

  return Response.json(
    {
      configured: true,
      twilioAccountSid: body.twilioAccountSid,
      twilioFromNumber: body.twilioFromNumber,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: Request): Promise<Response> {
  const config = getConfig();
  const { db } = getDb(config.databaseUrl);
  const access = await accessFor(request, db);
  if (!access.allowed) {
    return Response.json(
      { error: 'Settings are for Admins and owners', reason: access.reason },
      { status: denialStatus(access), headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let body: z.infer<typeof FallbackBody>;
  try {
    body = FallbackBody.parse(await request.json());
  } catch (error: unknown) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'invalid fallback contact' },
      { status: 400 },
    );
  }

  const now = systemClock.now();
  const [inserted] = await db
    .insert(person)
    .values({
      companyId: access.companyId,
      name: body.name,
      phone: body.phone,
      role: 'monitor',
      consent: 'granted',
    })
    .returning();
  if (!inserted) {
    return Response.json({ error: 'the fallback insert failed' }, { status: 500 });
  }
  await appendFallback(db, access.companyId, inserted.id);

  return Response.json(
    { personId: inserted.id, name: inserted.name, phone: inserted.phone },
    { status: 201, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function PATCH(request: Request): Promise<Response> {
  const config = getConfig();
  const { db } = getDb(config.databaseUrl);
  const access = await accessFor(request, db);
  if (!access.allowed) {
    return Response.json(
      { error: 'Settings are for Admins and owners', reason: access.reason },
      { status: denialStatus(access), headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let body: z.infer<typeof ReorderBody>;
  try {
    body = ReorderBody.parse(await request.json());
  } catch (error: unknown) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'invalid order' },
      { status: 400 },
    );
  }

  await reorderFallbacks(db, access.companyId, body.order);
  return Response.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function DELETE(request: Request): Promise<Response> {
  const config = getConfig();
  const { db } = getDb(config.databaseUrl);
  const access = await accessFor(request, db);
  if (!access.allowed) {
    return Response.json(
      { error: 'Settings are for Admins and owners', reason: access.reason },
      { status: denialStatus(access), headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const url = new URL(request.url);
  const personId = url.searchParams.get('personId');
  if (!personId) {
    return Response.json({ error: 'personId is required' }, { status: 400 });
  }

  await removeFallback(db, access.companyId, personId);
  return Response.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
