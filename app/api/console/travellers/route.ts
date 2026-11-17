import { z } from 'zod';

import { isAdmin } from '@/server/console/access';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { sendInvitation } from '@/server/console/enrolment';
import { listEnrolments } from '@/server/db/repo/enrolment';
import { listTravellers } from '@/server/db/repo/person';
import { parseInvite } from '@/server/domain/enrolment';
import { webDeps } from '@/server/web-deps';

/**
 * Enrolment from the Console (`GLOSSARY.md`): the invitations an Admin has
 * sent, the details waiting for review, and the Travellers Waycheck serves.
 * Admins get all of it. Monitors and Approvers get the Travellers list only,
 * without email addresses. POST sends an invitation for a Traveller, Monitor
 * or Approver by text, email or both. Admin only.
 */

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const deps = await webDeps();
  const now = deps.clock.now();
  const access = await consoleGate(request, deps.db, now, { refusal: 'The Travellers list is for Monitors, Approvers and Admins' });
  if (access instanceof Response) return access;

  const travellers = await listTravellers(deps.db, access.companyId);

  if (!isAdmin(access.role)) {
    return noStoreJson({
      manage: false,
      travellers: travellers.map((who) => ({
        personId: who.id,
        name: who.name,
        phone: who.phone,
        emergencyContactName: who.emergencyContactName,
        emergencyContactPhone: who.emergencyContactPhone,
        emergencyContactRelationship: who.emergencyContactRelationship,
      })),
    });
  }

  const [invited, submitted] = await Promise.all([
    listEnrolments(deps.db, access.companyId, ['invited']),
    listEnrolments(deps.db, access.companyId, ['submitted']),
  ]);

  return noStoreJson({
    manage: true,
    invited: invited.map((row) => ({
      enrolmentId: row.id,
      role: row.role,
      invitedPhone: row.invitedPhone,
      invitedEmail: row.invitedEmail,
      linkSentAt: row.linkSentAt.toISOString(),
      expiresAt: row.tokenExpiresAt.toISOString(),
      expired: row.tokenExpiresAt.getTime() <= now.getTime(),
    })),
    submitted: submitted.map((row) => ({
      enrolmentId: row.id,
      role: row.role,
      name: row.name,
      phone: row.phone,
      email: row.email,
      emergencyContactName: row.emergencyContactName,
      emergencyContactPhone: row.emergencyContactPhone,
      emergencyContactRelationship: row.emergencyContactRelationship,
      submittedAt: row.submittedAt?.toISOString() ?? null,
    })),
    travellers: travellers.map((who) => ({
      personId: who.id,
      name: who.name,
      phone: who.phone,
      email: who.email,
      emergencyContactName: who.emergencyContactName,
      emergencyContactPhone: who.emergencyContactPhone,
      emergencyContactRelationship: who.emergencyContactRelationship,
    })),
  });
}

export async function POST(request: Request): Promise<Response> {
  const deps = await webDeps();
  const access = await consoleGate(request, deps.db, deps.clock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const raw = await readJson(request, z.unknown());
  if (raw instanceof Response) return raw;

  const invite = parseInvite(raw);
  if (!invite.ok) return noStoreJson({ error: invite.error }, 400);

  const outcome = await sendInvitation(deps, {
    companyId: access.companyId,
    userId: access.userId,
    ...invite.value,
  });
  if (outcome.kind === 'conflict') {
    return noStoreJson({ error: outcome.message }, 409);
  }
  return noStoreJson({
    enrolmentId: outcome.enrolmentId,
    resent: outcome.kind === 'resent',
    smsQueued: outcome.smsQueued,
    emailSent: outcome.emailSent,
  }, 201);
}
