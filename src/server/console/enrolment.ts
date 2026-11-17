import { and, eq, inArray } from 'drizzle-orm';

import { ENROLMENT_LINK_TTL_DAYS } from '../config';
import type { Executor } from '../db/client';
import { findMembershipByEmail, grantConsoleAccess } from '../db/repo/console-member';
import { hashEnrolmentToken, newEnrolmentToken } from '../crypto/enrolment-token';
import {
  findEnrolmentById,
  findEnrolmentByTokenHash,
  findInviterEmail,
  findOpenEnrolments,
  insertEnrolment,
  rotateEnrolmentToken,
  StaleEnrolmentError,
  transitionEnrolment,
} from '../db/repo/enrolment';
import { findActiveByTraveller } from '../db/repo/journey';
import {
  appendToList,
  findCompanyById,
  findPersonById,
  findPersonByPhone,
  findTravellerByEmail,
  isReenrollableTraveller,
  isReusableContact,
} from '../db/repo/person';
import { person, type Person, type PersonRole } from '../db/schema';
import type { Deps } from '../deps';
import {
  enrolmentUrl,
  parseEnrolmentSubmission,
  parseTravellerEdit,
  publicBase,
  withArticle,
} from '../domain/enrolment';
import {
  contactWelcomeEmail,
  contactWelcomeText,
  enrolmentInvitationEmail,
  enrolmentInvitationText,
  enrolmentSubmittedEmail,
  travellerWelcomeEmail,
  travellerWelcomeText,
} from '../domain/messages';
import { assertConsentTransition, consentStatusesInto } from '../domain/transitions';
import type { PendingJob } from '../jobs/queues';
import type { Logger } from '../log';
import { resolveCompanyMailer } from '../mail/company-mailer';
import { MailFailedError, type Mailer, type SendMailInput } from '../mail/mailer';
import { enqueueAll, queueText } from '../outbox';
import { MS_PER_DAY } from '../clock';

/**
 * Enrolment: how a person becomes a Traveller, Monitor or Approver. An Admin
 * invites by number or email, the person fills in a form, an Admin approves.
 * Approval of a Traveller grants `consent`, which is the gate `handleInbound`
 * already enforces; removal revokes it. Approval of a Monitor or Approver adds
 * them to their list and gives them a Console login. Each function runs one
 * transaction, collects its jobs, enqueues them after the commit (safety
 * invariant 2), and then sends email.
 */

export type EnrolmentDeps = Pick<Deps, 'db' | 'clock' | 'log' | 'enqueue' | 'config' | 'mailer'>;

export function duplicatePhoneMessage(phone: string, name: string): string {
  return `${phone} already belongs to ${name}. Each number can be enrolled once.`;
}

// ponytail: enrolment emails send inline after commit; move to a queued mail job if Admins report lost emails.
async function sendMail(
  mailer: Mailer,
  input: SendMailInput,
  log: Logger,
  context: Record<string, string>,
): Promise<boolean> {
  try {
    await mailer.send(input);
    return true;
  } catch (error) {
    if (!(error instanceof MailFailedError)) throw error;
    log.error('enrolment email not sent', { ...context, error: error.message });
    return false;
  }
}

/**
 * Who holds this number, and whether that stops this role taking it. A removed
 * Traveller may come back only as a Traveller; a Monitor or Approver on no list
 * may take a Monitor or Approver role.
 */
async function numberHolder(
  exec: Executor,
  companyId: string,
  phone: string,
  role: PersonRole,
): Promise<{ readonly existing: Person | undefined; readonly blocked: boolean }> {
  const existing = await findPersonByPhone(exec, companyId, phone);
  if (existing === undefined) return { existing, blocked: false };
  const free = role === 'traveller' ? isReenrollableTraveller(existing) : await isReusableContact(exec, existing);
  return { existing, blocked: !free };
}

export type InviteOutcome =
  | {
      kind: 'invited' | 'resent';
      enrolmentId: string;
      smsQueued: boolean;
      emailSent: boolean | null;
    }
  | { kind: 'conflict'; message: string };

export async function sendInvitation(
  deps: EnrolmentDeps,
  input: { companyId: string; userId: string; role: PersonRole; phone: string | null; email: string | null },
): Promise<InviteOutcome> {
  const now = deps.clock.now();
  const jobs: PendingJob[] = [];
  const { token, hash } = newEnrolmentToken();
  const url = enrolmentUrl(deps.config.publicBaseUrl, token);

  const result = await deps.db.transaction(async (tx) => {
    if (input.phone !== null) {
      const { existing, blocked } = await numberHolder(tx, input.companyId, input.phone, input.role);
      if (existing && blocked) {
        return { kind: 'conflict', message: duplicatePhoneMessage(input.phone, existing.name) } as const;
      }
    }
    if (input.email !== null) {
      if (input.role === 'traveller') {
        const holder = await findTravellerByEmail(tx, input.companyId, input.email);
        if (holder) {
          return { kind: 'conflict', message: `${input.email} already belongs to the Traveller ${holder.name}.` } as const;
        }
      } else {
        const membership = await findMembershipByEmail(tx, input.companyId, input.email);
        if (membership && membership.role !== 'admin') {
          return { kind: 'conflict', message: `${input.email} already has Console access in this Company.` } as const;
        }
      }
    }

    const open = await findOpenEnrolments(tx, input.companyId, input);
    if (new Set(open.map((row) => row.id)).size > 1) {
      return {
        kind: 'conflict',
        message: 'That number and email belong to two different invitations. Cancel one first.',
      } as const;
    }
    const [current] = open;
    if (current && current.role !== input.role) {
      return {
        kind: 'conflict',
        message: `This number or email already has an open invitation for ${withArticle(current.role)}. Cancel it first.`,
      } as const;
    }
    if (current?.state === 'submitted') {
      return {
        kind: 'conflict',
        message: 'This person has already sent their details. Review them below.',
      } as const;
    }

    const fresh = {
      tokenHash: hash,
      tokenExpiresAt: new Date(now.getTime() + ENROLMENT_LINK_TTL_DAYS * MS_PER_DAY),
      invitedByUserId: input.userId,
    };
    const resent = current !== undefined;
    const row = current
      ? await rotateEnrolmentToken(tx, current, fresh, now)
      : await insertEnrolment(
          tx,
          { companyId: input.companyId, invitedPhone: input.phone, invitedEmail: input.email, role: input.role, ...fresh },
          now,
        );
    // The invitation was answered between the read and the write.
    if (!row) {
      return {
        kind: 'conflict',
        message: 'This person has already sent their details. Review them below.',
      } as const;
    }

    const company = await findCompanyById(tx, input.companyId);
    if (!company) throw new Error(`sendInvitation: Company ${input.companyId} does not exist`);

    if (row.invitedPhone !== null) {
      await queueText(
        tx,
        jobs,
        {
          companyId: row.companyId,
          personId: null,
          toPhone: row.invitedPhone,
          purpose: 'enrolment_invitation',
          body: enrolmentInvitationText({ companyName: company.name, url, role: row.role }),
          // A resend has a new hash, so it gets a new row.
          dedupeKey: `enrolment_invitation:${row.id}:${hash.slice(0, 16)}`,
        },
        now,
      );
    }
    return { kind: 'ok', row, resent, companyName: company.name } as const;
  });

  if (result.kind === 'conflict') return result;

  await enqueueAll(deps.enqueue, jobs);

  let emailSent: boolean | null = null;
  const { row } = result;
  if (row.invitedEmail !== null) {
    const mailer = await resolveCompanyMailer(deps, row.companyId);
    emailSent = await sendMail(
      mailer,
      { to: row.invitedEmail, ...enrolmentInvitationEmail({ companyName: result.companyName, url, role: row.role }) },
      deps.log,
      { enrolmentId: row.id },
    );
  }
  deps.log.info('enrolment link sent', { enrolmentId: row.id, resent: result.resent });
  return {
    kind: result.resent ? 'resent' : 'invited',
    enrolmentId: row.id,
    smsQueued: row.invitedPhone !== null,
    emailSent,
  };
}

export type SubmitOutcome =
  | { kind: 'submitted' }
  | { kind: 'invalid'; message: string }
  | { kind: 'not_found' }
  | { kind: 'expired' }
  | { kind: 'already_submitted' }
  | { kind: 'conflict'; message: string };

export async function submitEnrolment(
  deps: EnrolmentDeps,
  input: { token: string; raw: unknown },
): Promise<SubmitOutcome> {
  const now = deps.clock.now();

  const result = await deps.db.transaction(async (tx) => {
    const row = await findEnrolmentByTokenHash(tx, hashEnrolmentToken(input.token));
    if (!row || row.state === 'cancelled' || row.state === 'rejected') return { kind: 'not_found' } as const;
    if (row.state !== 'invited') return { kind: 'already_submitted' } as const;
    if (row.tokenExpiresAt.getTime() <= now.getTime()) return { kind: 'expired' } as const;

    const parsed = parseEnrolmentSubmission(input.raw, row.role);
    if (!parsed.ok) return { kind: 'invalid', message: parsed.error } as const;
    const details = parsed.value;

    const { existing, blocked } = await numberHolder(tx, row.companyId, details.phone, row.role);
    if (existing && blocked) {
      return {
        kind: 'conflict',
        message: 'This number is already enrolled with Waycheck. Contact your Admin.',
      } as const;
    }
    if (row.role !== 'traveller') {
      const membership = await findMembershipByEmail(tx, row.companyId, details.email);
      if (membership && membership.role !== 'admin') {
        return {
          kind: 'conflict',
          message: 'This email already has Console access with Waycheck. Contact your Admin.',
        } as const;
      }
    }

    try {
      const submitted = await transitionEnrolment(
        tx,
        row,
        'submitted',
        {
          name: details.name,
          phone: details.phone,
          email: details.email,
          emergencyContactName: details.emergencyContact?.name ?? null,
          emergencyContactPhone: details.emergencyContact?.phone ?? null,
          emergencyContactRelationship: details.emergencyContact?.relationship ?? null,
          consentedAt: now,
          dutiesAcceptedAt: row.role === 'traveller' ? null : now,
          submittedAt: now,
        },
        now,
      );
      const company = await findCompanyById(tx, row.companyId);
      const inviterEmail = await findInviterEmail(tx, submitted);
      return { kind: 'submitted', submitted, companyName: company?.name ?? '', inviterEmail } as const;
    } catch (error) {
      if (error instanceof StaleEnrolmentError) return { kind: 'already_submitted' } as const;
      throw error;
    }
  });

  if (result.kind !== 'submitted') return result;

  const { submitted } = result;
  if (result.inviterEmail === undefined) {
    deps.log.warn('enrolment submitted but the inviting Admin has no email', { enrolmentId: submitted.id });
  } else {
    // The operator transport, not the Company's: the email carries a Console link.
    await sendMail(
      deps.mailer,
      {
        to: result.inviterEmail,
        ...enrolmentSubmittedEmail({
          personName: submitted.name ?? '',
          companyName: result.companyName,
          reviewUrl: `${publicBase(deps.config.publicBaseUrl)}/console/travellers`,
        }),
      },
      deps.log,
      { enrolmentId: submitted.id },
    );
  }
  return { kind: 'submitted' };
}

export type DecideOutcome =
  | { kind: 'approved'; personId: string; emailSent: boolean }
  | { kind: 'rejected' }
  | { kind: 'not_found' }
  | { kind: 'not_pending' }
  | { kind: 'conflict'; message: string };

export async function decideEnrolment(
  deps: EnrolmentDeps,
  input: { companyId: string; userId: string; enrolmentId: string; decision: 'approve' | 'reject' },
): Promise<DecideOutcome> {
  const now = deps.clock.now();
  const jobs: PendingJob[] = [];
  const signInUrl = `${publicBase(deps.config.publicBaseUrl)}/sign-in`;

  const result = await deps.db.transaction(async (tx) => {
    const row = await findEnrolmentById(tx, input.companyId, input.enrolmentId);
    if (!row) return { kind: 'not_found' } as const;
    if (row.state !== 'submitted') return { kind: 'not_pending' } as const;
    const decided = { decidedByUserId: input.userId, decidedAt: now };

    try {
      if (input.decision === 'reject') {
        await transitionEnrolment(tx, row, 'rejected', decided, now);
        return { kind: 'rejected' } as const;
      }

      const [name, phone, email] = [row.name, row.phone, row.email];
      if (name === null || phone === null || email === null) {
        throw new Error('a submitted enrolment has no name, phone or email');
      }
      const role = row.role;
      const { existing, blocked } = await numberHolder(tx, input.companyId, phone, role);
      if (existing && blocked) {
        return { kind: 'conflict', message: duplicatePhoneMessage(phone, existing.name) } as const;
      }
      if (role !== 'traveller') {
        const membership = await findMembershipByEmail(tx, input.companyId, email);
        if (membership && membership.role !== 'admin') {
          return { kind: 'conflict', message: `${email} already has Console access in this Company.` } as const;
        }
      }
      const company = await findCompanyById(tx, input.companyId);
      if (!company) throw new Error(`decideEnrolment: Company ${input.companyId} does not exist`);

      // A removed Traveller's row is reused: Journeys point at it (CONSENT_EDGES: revoked to granted).
      assertConsentTransition(existing?.consent ?? null, 'granted');
      const values = {
        name,
        email: row.email,
        emergencyContactName: row.emergencyContactName,
        emergencyContactPhone: row.emergencyContactPhone,
        emergencyContactRelationship: row.emergencyContactRelationship,
        role,
        consent: 'granted',
        updatedAt: now,
      } as const;
      const [saved] = existing
        ? await tx.update(person).set(values).where(eq(person.id, existing.id)).returning()
        : await tx.insert(person).values({ companyId: input.companyId, phone, ...values }).returning();
      if (!saved) throw new Error('decideEnrolment: the person write returned no row');

      // A Monitor or Approver joins the bottom of their list and gets a Console login in the same commit.
      if (role !== 'traveller') {
        await appendToList(tx, input.companyId, role, saved.id);
        await grantConsoleAccess(tx, { companyId: input.companyId, email, name: saved.name, role }, now);
      }

      await transitionEnrolment(tx, row, 'approved', { ...decided, personId: saved.id }, now);
      if (role === 'traveller') {
        await queueText(
          tx,
          jobs,
          {
            companyId: input.companyId,
            personId: saved.id,
            purpose: 'traveller_welcome',
            body: travellerWelcomeText({
              travellerName: saved.name,
              companyName: company.name,
              smsNumber: company.smsNumber,
            }),
            dedupeKey: `traveller_welcome:${row.id}`,
          },
          now,
        );
      } else {
        await queueText(
          tx,
          jobs,
          {
            companyId: input.companyId,
            personId: saved.id,
            purpose: 'contact_welcome',
            body: contactWelcomeText({ personName: saved.name, companyName: company.name, role, signInUrl }),
            dedupeKey: `contact_welcome:${row.id}`,
          },
          now,
        );
      }
      return { kind: 'approved', saved, company, role } as const;
    } catch (error) {
      if (error instanceof StaleEnrolmentError) return { kind: 'not_pending' } as const;
      throw error;
    }
  });

  if (result.kind !== 'approved') return result;

  await enqueueAll(deps.enqueue, jobs);
  const { saved, company, role } = result;
  let emailSent = false;
  if (saved.email !== null) {
    const mailer = await resolveCompanyMailer(deps, company.id);
    const body =
      role === 'traveller'
        ? travellerWelcomeEmail({
            travellerName: saved.name,
            companyName: company.name,
            smsNumber: company.smsNumber,
          })
        : contactWelcomeEmail({
            personName: saved.name,
            companyName: company.name,
            role,
            signInUrl,
            email: saved.email,
          });
    emailSent = await sendMail(mailer, { to: saved.email, ...body }, deps.log, {
      enrolmentId: input.enrolmentId,
      personId: saved.id,
    });
  }
  deps.log.info('enrolment approved', { enrolmentId: input.enrolmentId, personId: saved.id, role });
  return { kind: 'approved', personId: saved.id, emailSent };
}

export type CancelOutcome = { kind: 'cancelled' } | { kind: 'not_found' } | { kind: 'not_pending' };

export async function cancelEnrolment(
  deps: EnrolmentDeps,
  input: { companyId: string; enrolmentId: string },
): Promise<CancelOutcome> {
  const now = deps.clock.now();
  return deps.db.transaction(async (tx): Promise<CancelOutcome> => {
    const row = await findEnrolmentById(tx, input.companyId, input.enrolmentId);
    if (!row) return { kind: 'not_found' };
    if (row.state !== 'invited') return { kind: 'not_pending' };
    try {
      await transitionEnrolment(tx, row, 'cancelled', {}, now);
    } catch (error) {
      if (error instanceof StaleEnrolmentError) return { kind: 'not_pending' };
      throw error;
    }
    return { kind: 'cancelled' };
  });
}

export type UpdateOutcome =
  | { kind: 'updated' }
  | { kind: 'invalid'; message: string }
  | { kind: 'not_found' }
  | { kind: 'conflict'; message: string };

export async function updateTraveller(
  deps: EnrolmentDeps,
  input: { companyId: string; personId: string; raw: unknown },
): Promise<UpdateOutcome> {
  const now = deps.clock.now();
  return deps.db.transaction(async (tx): Promise<UpdateOutcome> => {
    const who = await findPersonById(tx, input.companyId, input.personId);
    if (!who || who.role !== 'traveller' || who.consent !== 'granted') return { kind: 'not_found' };

    const parsed = parseTravellerEdit(input.raw);
    if (!parsed.ok) return { kind: 'invalid', message: parsed.error };
    const details = parsed.value;

    const holder = await findPersonByPhone(tx, input.companyId, details.phone);
    if (holder && holder.id !== who.id) {
      return { kind: 'conflict', message: duplicatePhoneMessage(details.phone, holder.name) };
    }

    await tx
      .update(person)
      .set({
        name: details.name,
        phone: details.phone,
        email: details.email,
        emergencyContactName: details.emergencyContact?.name ?? null,
        emergencyContactPhone: details.emergencyContact?.phone ?? null,
        emergencyContactRelationship: details.emergencyContact?.relationship ?? null,
        updatedAt: now,
      })
      .where(eq(person.id, who.id));
    return { kind: 'updated' };
  });
}

export type RemoveOutcome = { kind: 'removed' } | { kind: 'not_found' } | { kind: 'busy'; message: string };

/** Revokes consent and keeps the row: Journeys reference it, and Reports still show them. */
export async function removeTraveller(
  deps: EnrolmentDeps,
  input: { companyId: string; personId: string },
): Promise<RemoveOutcome> {
  const now = deps.clock.now();
  return deps.db.transaction(async (tx): Promise<RemoveOutcome> => {
    const who = await findPersonById(tx, input.companyId, input.personId);
    if (!who || who.role !== 'traveller' || who.consent !== 'granted') return { kind: 'not_found' };
    if (await findActiveByTraveller(tx, who.id)) {
      return { kind: 'busy', message: `${who.name} has a Journey in progress. Close it on the Live Board first.` };
    }
    assertConsentTransition(who.consent, 'revoked');
    // Conditional on consent still allowing the edge, so two Admins removing at
    // once record one removal: the second sees not_found, the truth by then.
    const revoked = await tx
      .update(person)
      .set({ consent: 'revoked', updatedAt: now })
      .where(and(eq(person.id, who.id), inArray(person.consent, consentStatusesInto('revoked'))))
      .returning({ id: person.id });
    return revoked.length > 0 ? { kind: 'removed' } : { kind: 'not_found' };
  });
}
