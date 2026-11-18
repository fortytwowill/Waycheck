import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { resolveBoardAccess } from '@/server/console/access';
import {
  cancelEnrolment,
  duplicatePhoneMessage,
  decideEnrolment,
  sendInvitation,
  removeTraveller,
  submitEnrolment,
  updateTraveller,
} from '@/server/console/enrolment';
import { createDeclaring } from '@/server/db/repo/journey';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  enrolment,
  fallback,
  journey,
  messageLog,
  person,
  type PersonRole,
} from '@/server/db/schema';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runMessageSend } from '@/server/jobs/handlers/message-send';

import { GET as journeyRoute } from '../../app/api/console/journeys/[journeyId]/route';
import { DELETE as removeContact } from '../../app/api/console/contacts/route';
import { GET as listRoute, POST as invitePost } from '../../app/api/console/travellers/route';
import { POST as enrolRoute } from '../../app/api/enrol/[token]/route';
import { createHarness, seedFixture, testDbUrl, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: Enrolment, the only way a person becomes a Traveller, Monitor or
 *     Approver. A number texts Waycheck only after an Admin has invited it, the
 *     person has sent their details and an Admin has approved; removal closes
 *     the door again. A Monitor or Approver also gets a Console login at the
 *     role they were invited as, and loses it when removed from the list, but
 *     an Admin's login is never touched
 *   fails_when: an unapproved or removed number is answered, an invitation text
 *     does not reach a number nobody has enrolled yet, a link works after it
 *     expires, is replaced or is cancelled, an approval or rejection can be
 *     decided twice, a removed Traveller is not re-enrolled onto their old row,
 *     a Monitor or Approver is approved without the duties tick, lands on the
 *     wrong list or login role, keeps their login after removal, an Admin
 *     approved as a Monitor loses their Admin login, or the Console routes
 *     answer the wrong person
 *   no_claim: does not cover the pages, real email or SMS delivery (the
 *     FakeGateway and the recording mailer stand in), or Mantine rendering
 */

let harness: Harness;
vi.mock('@/server/web-deps', () => ({ webDeps: async () => harness.deps }));

const savedDatabaseUrl = process.env.DATABASE_URL;
afterAll(() => {
  vi.useRealTimers();
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let fixture: Awaited<ReturnType<typeof seedFixture>>;
const now = new Date('2026-07-15T18:00:00.000Z');
const ADMIN = 'auth-admin';
const NEW_PHONE = '+14035550120';

const FORM = {
  name: 'Riley Rookie',
  phone: '403 555 0120',
  email: 'Riley@Example.com',
  emergencyContactName: 'Sam Rookie',
  emergencyContactPhone: '403 555 0199',
  emergencyContactRelationship: 'Spouse',
  consent: true,
};

async function addUser(id: string, role: string, token: string): Promise<void> {
  await harness.db.insert(authUser).values({
    id,
    name: id,
    email: `${id === ADMIN ? 'admin' : id}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: `member-${id}`,
    organizationId: fixture.company.id,
    userId: id,
    role,
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: `session-${id}`,
    token,
    expiresAt: new Date(now.getTime() + 60 * 60_000),
    createdAt: now,
    updatedAt: now,
    userId: id,
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  process.env.DATABASE_URL = testDbUrl();
  resetConfigCache();
  harness = createHarness(now);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  await harness.db.insert(authOrganization).values({
    id: fixture.company.id,
    name: fixture.company.name,
    slug: 'test-co',
    createdAt: now,
    updatedAt: now,
  });
  await addUser(ADMIN, 'admin', 'admin-token');
});

const invite = (role: PersonRole, phone: string | null, email: string | null) =>
  sendInvitation(harness.deps, { companyId: fixture.company.id, userId: ADMIN, role, phone, email });

const submit = (token: string, raw: unknown = FORM) => submitEnrolment(harness.deps, { token, raw });

const decide = (enrolmentId: string, decision: 'approve' | 'reject') =>
  decideEnrolment(harness.deps, { companyId: fixture.company.id, userId: ADMIN, enrolmentId, decision });

const TOKEN = /\/enrol\/([A-Za-z0-9_-]+)/;

async function invitationRows() {
  return harness.db.select().from(messageLog).where(eq(messageLog.purpose, 'enrolment_invitation'));
}

/** Every token any invitation text carried, so a resend's new one is the difference. */
async function smsTokens(): Promise<string[]> {
  const rows = await invitationRows();
  return rows.map((r) => TOKEN.exec(r.body)?.[1]).filter((t): t is string => t !== undefined);
}

/** Invites a phone and returns the one link that was not there before. */
async function inviteForToken(phone = NEW_PHONE, role: PersonRole = 'traveller', email: string | null = null) {
  const before = await smsTokens();
  const outcome = await invite(role, phone, email);
  if (outcome.kind === 'conflict') throw new Error(outcome.message);
  const [token] = (await smsTokens()).filter((t) => !before.includes(t));
  if (!token) throw new Error('the invitation text carried no new link');
  return { outcome, token };
}

async function enrolledAndApproved() {
  const { outcome, token } = await inviteForToken();
  await submit(token);
  const approved = await decide(outcome.enrolmentId, 'approve');
  if (approved.kind !== 'approved') throw new Error('expected approval');
  return { enrolmentId: outcome.enrolmentId, personId: approved.personId, token };
}

async function enrolmentRow(id: string) {
  const [row] = await harness.db.select().from(enrolment).where(eq(enrolment.id, id));
  return row!;
}

async function personByPhone(phone: string) {
  const [row] = await harness.db.select().from(person).where(eq(person.phone, phone));
  return row;
}

const inbound = (from: string, body: string, providerSid: string) =>
  handleInbound(harness.deps, { to: fixture.company.smsNumber, from, body, providerSid });

describe('inviting', () => {
  it('texts a number nobody has enrolled and emails the address with the same link', async () => {
    const outcome = await invite('traveller', NEW_PHONE, 'new.traveller@example.com');
    expect(outcome).toMatchObject({ kind: 'invited', smsQueued: true, emailSent: true });

    const rows = await invitationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ personId: null, toPhone: NEW_PHONE, status: 'pending' });

    await runMessageSend(harness.deps, { messageId: rows[0]!.id });
    expect(harness.gateway.sent[0]?.to).toBe(NEW_PHONE);

    expect(harness.mailer.sent).toHaveLength(1);
    expect(harness.mailer.sent[0]?.to).toBe('new.traveller@example.com');
    expect(TOKEN.exec(harness.mailer.sent[0]!.text)?.[1]).toBe(TOKEN.exec(rows[0]!.body)?.[1]);
  });

  it('sends a fresh link on a second invitation and kills the old one', async () => {
    const first = await inviteForToken();
    const second = await inviteForToken();
    expect(second.outcome.kind).toBe('resent');
    expect(second.outcome.enrolmentId).toBe(first.outcome.enrolmentId);

    expect(await invitationRows()).toHaveLength(2);
    expect(await submit(first.token)).toEqual({ kind: 'not_found' });
    expect(await submit(second.token)).toEqual({ kind: 'submitted' });
  });

  it('refuses a number or email somebody already holds, and a person who already replied', async () => {
    expect(await invite('traveller', fixture.monitor.phone, null)).toEqual({
      kind: 'conflict',
      message: duplicatePhoneMessage(fixture.monitor.phone, 'Morgan Monitor'),
    });

    await harness.db.update(person).set({ email: 'Taylor@Example.com' }).where(eq(person.id, fixture.traveller.id));
    expect(await invite('traveller', null, 'taylor@example.com')).toEqual({
      kind: 'conflict',
      message: 'taylor@example.com already belongs to the Traveller Taylor Traveller.',
    });

    const { token } = await inviteForToken();
    await submit(token);
    expect(await invite('traveller', NEW_PHONE, null)).toEqual({
      kind: 'conflict',
      message: 'This person has already sent their details. Review them below.',
    });
  });
});

describe('submitting the form', () => {
  it('records the details, tells the inviter, and refuses a second submit', async () => {
    const { outcome, token } = await inviteForToken();
    expect(await submit(token)).toEqual({ kind: 'submitted' });

    const row = await enrolmentRow(outcome.enrolmentId);
    expect(row).toMatchObject({
      state: 'submitted',
      name: 'Riley Rookie',
      phone: NEW_PHONE,
      email: 'riley@example.com',
      emergencyContactName: 'Sam Rookie',
      emergencyContactPhone: '+14035550199',
      emergencyContactRelationship: 'Spouse',
    });
    expect(row.consentedAt).not.toBeNull();
    expect(harness.mailer.sent.at(-1)).toMatchObject({
      to: 'admin@example.com',
      subject: 'Riley Rookie sent their Waycheck enrolment',
    });

    expect(await submit(token)).toEqual({ kind: 'already_submitted' });
  });

  it('refuses a link after seven days', async () => {
    const { token } = await inviteForToken();
    harness.clock.advanceMinutes(7 * 24 * 60 + 1);
    expect(await submit(token)).toEqual({ kind: 'expired' });
  });

  it('refuses a number an enrolled person already holds, and an emergency number equal to their own', async () => {
    const { token } = await inviteForToken();
    expect(await submit(token, { ...FORM, phone: fixture.monitor.phone })).toEqual({
      kind: 'conflict',
      message: 'This number is already enrolled with Waycheck. Contact your Admin.',
    });
    expect(await submit(token, { ...FORM, emergencyContactPhone: FORM.phone })).toEqual({
      kind: 'invalid',
      message: 'Your emergency contact needs a different number from yours.',
    });
  });
});

describe('the access gate', () => {
  it('answers nobody until approval, then lets the Traveller declare a Journey', async () => {
    const { outcome, token } = await inviteForToken();
    expect(await inbound(NEW_PHONE, 'JOURNEY', 'SM1')).toEqual({ handled: false, reason: 'unknown_sender' });

    await submit(token);
    expect(await inbound(NEW_PHONE, 'JOURNEY', 'SM2')).toEqual({ handled: false, reason: 'unknown_sender' });

    await decide(outcome.enrolmentId, 'approve');
    expect(await inbound(NEW_PHONE, 'JOURNEY', 'SM3')).toMatchObject({ handled: true });
    const riley = await personByPhone(NEW_PHONE);
    const questions = await harness.db
      .select()
      .from(messageLog)
      .where(and(eq(messageLog.purpose, 'declaration_question'), eq(messageLog.personId, riley!.id)));
    expect(questions).toHaveLength(1);
  });
});

describe('approving and rejecting', () => {
  it('creates the Traveller, texts and emails instructions, and cannot be decided twice', async () => {
    const { outcome, token } = await inviteForToken();
    await submit(token);

    const approved = await decide(outcome.enrolmentId, 'approve');
    expect(approved).toMatchObject({ kind: 'approved', emailSent: true });

    const riley = await personByPhone(NEW_PHONE);
    expect(riley).toMatchObject({
      role: 'traveller',
      consent: 'granted',
      name: 'Riley Rookie',
      emergencyContactName: 'Sam Rookie',
      emergencyContactPhone: '+14035550199',
      emergencyContactRelationship: 'Spouse',
    });
    expect((await enrolmentRow(outcome.enrolmentId)).personId).toBe(riley!.id);

    const welcomes = await harness.db.select().from(messageLog).where(eq(messageLog.purpose, 'traveller_welcome'));
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0]).toMatchObject({
      personId: riley!.id,
      body: 'Waycheck: welcome, Riley Rookie. Test Co has approved you. Before you drive, text JOURNEY to +14035550100 and answer the questions. Text START when you leave, OK at each Check-in and ARRIVED when you get there.',
    });
    expect(harness.mailer.sent.at(-1)).toMatchObject({
      to: 'riley@example.com',
      subject: 'You are approved for Waycheck',
    });

    expect(await decide(outcome.enrolmentId, 'approve')).toEqual({ kind: 'not_pending' });
    expect(await decide(outcome.enrolmentId, 'reject')).toEqual({ kind: 'not_pending' });
  });

  it('rejects without creating anyone or sending anything', async () => {
    const { outcome, token } = await inviteForToken();
    await submit(token);
    const sentBefore = harness.mailer.sent.length;
    const rowsBefore = (await harness.db.select().from(messageLog)).length;

    expect(await decide(outcome.enrolmentId, 'reject')).toEqual({ kind: 'rejected' });

    expect((await enrolmentRow(outcome.enrolmentId)).state).toBe('rejected');
    expect(await personByPhone(NEW_PHONE)).toBeUndefined();
    expect(harness.mailer.sent).toHaveLength(sentBefore);
    expect(await harness.db.select().from(messageLog)).toHaveLength(rowsBefore);
    expect(await submit(token)).toEqual({ kind: 'not_found' });
  });

  it('cancels an unanswered invitation and kills its link, but not an answered one', async () => {
    const { outcome, token } = await inviteForToken();
    const cancel = (enrolmentId: string) =>
      cancelEnrolment(harness.deps, { companyId: fixture.company.id, enrolmentId });
    expect(await cancel(outcome.enrolmentId)).toEqual({ kind: 'cancelled' });
    expect(await submit(token)).toEqual({ kind: 'not_found' });

    const answered = await inviteForToken('+14035550121');
    await submit(answered.token, { ...FORM, phone: '403 555 0121' });
    expect(await cancel(answered.outcome.enrolmentId)).toEqual({ kind: 'not_pending' });
  });
});

describe('removing a Traveller', () => {
  it('is refused while a Journey is in progress', async () => {
    await createDeclaring(
      harness.db,
      { companyId: fixture.company.id, travellerId: fixture.traveller.id, monitorId: fixture.monitor.id },
      now,
    );
    const result = await removeTraveller(harness.deps, {
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
    });
    expect(result).toEqual({
      kind: 'busy',
      message: 'Taylor Traveller has a Journey in progress. Close it on the Live Board first.',
    });
  });

  it('revokes consent so texts are ignored, and a re-invitation re-enrols the same row', async () => {
    const first = await enrolledAndApproved();
    expect(await removeTraveller(harness.deps, { companyId: fixture.company.id, personId: first.personId })).toEqual({
      kind: 'removed',
    });
    expect((await personByPhone(NEW_PHONE))?.consent).toBe('revoked');
    expect(await inbound(NEW_PHONE, 'JOURNEY', 'SM9')).toEqual({ handled: false, reason: 'no_consent' });

    const second = await inviteForToken();
    expect(second.outcome.kind).toBe('invited');
    await submit(second.token);
    const approved = await decide(second.outcome.enrolmentId, 'approve');

    expect(approved).toMatchObject({ kind: 'approved', personId: first.personId });
    expect((await personByPhone(NEW_PHONE))?.consent).toBe('granted');
  });
});

describe('editing a Traveller', () => {
  it('refuses a number another person holds', async () => {
    const result = await updateTraveller(harness.deps, {
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
      raw: { name: 'Taylor Traveller', phone: fixture.monitor.phone },
    });
    expect(result).toEqual({
      kind: 'conflict',
      message: duplicatePhoneMessage(fixture.monitor.phone, 'Morgan Monitor'),
    });
  });

  it('clears the emergency contact to null when all three fields are empty', async () => {
    const { personId } = await enrolledAndApproved();
    const result = await updateTraveller(harness.deps, {
      companyId: fixture.company.id,
      personId,
      raw: { name: 'Riley Rookie', phone: NEW_PHONE, email: '', emergencyContactName: '' },
    });
    expect(result).toEqual({ kind: 'updated' });
    expect(await personByPhone(NEW_PHONE)).toMatchObject({
      email: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      emergencyContactRelationship: null,
    });
  });

  it('will not edit a Monitor through the Traveller route', async () => {
    const result = await updateTraveller(harness.deps, {
      companyId: fixture.company.id,
      personId: fixture.monitor.id,
      raw: { name: 'Morgan Monitor', phone: fixture.monitor.phone },
    });
    expect(result).toEqual({ kind: 'not_found' });
  });
});

describe('the routes', () => {
  const get = (token?: string) =>
    listRoute(
      new Request('http://localhost/api/console/travellers', {
        headers: token ? { cookie: `better-auth.session_token=${token}` } : {},
      }),
    );

  const post = (token: string | undefined, body: unknown) =>
    invitePost(
      new Request('http://localhost/api/console/travellers', {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          'content-type': 'application/json',
          ...(token ? { cookie: `better-auth.session_token=${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
    );

  it('answers 401 with no session, a read-only list for a Monitor, and the three lists for the Admin', async () => {
    await addUser('mon', 'monitor', 'monitor-token');
    expect((await get()).status).toBe(401);

    const asMonitor = await get('monitor-token');
    expect(asMonitor.status).toBe(200);
    const monitorBody = (await asMonitor.json()) as { manage: boolean; travellers: object[] };
    expect(monitorBody.manage).toBe(false);
    expect(monitorBody).not.toHaveProperty('invited');
    expect(Object.keys(monitorBody.travellers[0]!)).toEqual([
      'personId',
      'name',
      'phone',
      'emergencyContactName',
      'emergencyContactPhone',
      'emergencyContactRelationship',
    ]);
    expect((await post('monitor-token', { role: 'traveller', phone: '403 555 0121' })).status).toBe(403);

    await invite('traveller', '+14035550121', null);
    await invite('monitor', null, 'waiting@example.com');
    const response = await get('admin-token');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      manage: boolean;
      invited: { role: string }[];
      submitted: unknown[];
      travellers: unknown[];
    };
    expect(body.manage).toBe(true);
    expect(body.invited.map((row) => row.role).sort()).toEqual(['monitor', 'traveller']);
    expect(body.submitted).toHaveLength(0);
    expect(body.travellers).toHaveLength(1);
  });

  it('answers a token that never existed with 404 and the sentence a cancelled link gets', async () => {
    const response = await enrolRoute(
      new Request('http://localhost/api/enrol/not-a-real-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(FORM),
      }),
      { params: Promise.resolve({ token: 'not-a-real-token' }) },
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'This link is not valid. Ask your Admin to send a new one.' });
  });

  it("shows the Traveller's emergency contact on their Journey's Timeline", async () => {
    const { personId } = await enrolledAndApproved();
    const startedAt = new Date(now.getTime() - 30 * 60_000);
    const [row] = await harness.db
      .insert(journey)
      .values({
        companyId: fixture.company.id,
        travellerId: personId,
        monitorId: fixture.monitor.id,
        state: 'underway',
        startPoint: 'Calgary',
        destination: 'Red Deer',
        plannedDeparture: startedAt,
        expectedArrival: new Date(startedAt.getTime() + 60 * 60_000),
        handsFree: true,
        startedAt,
        lastInboundAt: startedAt,
      })
      .returning();

    const response = await journeyRoute(
      new Request(`http://localhost/api/console/journeys/${row!.id}`, {
        headers: { cookie: 'better-auth.session_token=admin-token' },
      }),
      { params: Promise.resolve({ journeyId: row!.id }) },
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { emergencyContact: unknown }).emergencyContact).toEqual({
      name: 'Sam Rookie',
      phone: '+14035550199',
      relationship: 'Spouse',
    });
  });
});

describe('inviting a Monitor or an Approver', () => {
  const CASEY = { name: 'Casey Cover', phone: '403 555 0140', email: 'Casey@Example.com', consent: true, duties: true };
  const CASEY_PHONE = '+14035550140';

  const membershipsFor = (email: string) =>
    harness.db
      .select({ role: authMember.role })
      .from(authMember)
      .innerJoin(authUser, eq(authUser.id, authMember.userId))
      .where(eq(authUser.email, email));

  const list = async (ladder: 'monitor' | 'approver') =>
    (await harness.db.select().from(fallback).where(eq(fallback.ladder, ladder)).orderBy(fallback.position)).map(
      (row) => row.personId,
    );

  /** Invites, submits and approves; returns the approved Person's id. */
  async function join(role: 'monitor' | 'approver', phone: string, email: string, form: Record<string, unknown>) {
    const { outcome, token } = await inviteForToken(phone, role, email);
    expect(await submit(token, form)).toEqual({ kind: 'submitted' });
    const approved = await decide(outcome.enrolmentId, 'approve');
    if (approved.kind !== 'approved') throw new Error('expected approval');
    return approved.personId;
  }

  const removeFromContacts = (ladder: string, personId: string) =>
    removeContact(
      new Request(`http://localhost/api/console/contacts?ladder=${ladder}&personId=${personId}`, {
        method: 'DELETE',
        headers: { origin: 'http://localhost', cookie: 'better-auth.session_token=admin-token' },
      }),
    );

  async function signInAs(email: string, token: string): Promise<void> {
    const [user] = await harness.db.select().from(authUser).where(eq(authUser.email, email));
    await harness.db.insert(authSession).values({
      id: `session-${token}`,
      token,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      createdAt: now,
      updatedAt: now,
      userId: user!.id,
    });
  }

  it('adds an approved Monitor to the bottom of the list with a Monitor login and a welcome', async () => {
    const personId = await join('monitor', CASEY_PHONE, 'casey@example.com', CASEY);

    expect(await personByPhone(CASEY_PHONE)).toMatchObject({
      id: personId,
      role: 'monitor',
      consent: 'granted',
      emergencyContactName: null,
      emergencyContactPhone: null,
      emergencyContactRelationship: null,
    });
    expect(await list('monitor')).toEqual([fixture.monitor.id, personId]);
    expect(await membershipsFor('casey@example.com')).toEqual([{ role: 'monitor' }]);

    const welcomes = await harness.db.select().from(messageLog).where(eq(messageLog.purpose, 'contact_welcome'));
    expect(welcomes.map((row) => row.body)).toEqual([
      'Waycheck: welcome, Casey Cover. Test Co has added you as a Monitor. If a Traveller misses a Check-in or does not arrive, Waycheck texts you, then calls. Call the Traveller straight away. Sign in to the Console at http://localhost:3000/sign-in',
    ]);
    expect(harness.mailer.sent.at(-1)).toMatchObject({
      to: 'casey@example.com',
      subject: 'You are a Waycheck Monitor for Test Co',
    });

    await signInAs('casey@example.com', 'casey-token');
    expect(await resolveBoardAccess(harness.db, 'casey-token', now)).toMatchObject({
      allowed: true,
      role: 'monitor',
    });
  });

  it('refuses a Monitor form that does not accept the duties', async () => {
    const { token } = await inviteForToken(CASEY_PHONE, 'monitor');
    expect(await submit(token, { ...CASEY, duties: false })).toEqual({
      kind: 'invalid',
      message: 'Please confirm you accept the responsibilities above.',
    });
  });

  it('makes the first approved Approver the Approver, with an Approver login', async () => {
    const personId = await join('approver', '+14035550141', 'avery@example.com', {
      ...CASEY,
      name: 'Avery Approver',
      phone: '403 555 0141',
      email: 'avery@example.com',
    });

    expect(await list('approver')).toEqual([personId]);
    expect(await membershipsFor('avery@example.com')).toEqual([{ role: 'approver' }]);
    const welcomes = await harness.db.select().from(messageLog).where(eq(messageLog.purpose, 'contact_welcome'));
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0]?.body).toContain('reply YES or NO');
  });

  it('keeps an Admin login when the Admin is approved as a Monitor and later removed from the list', async () => {
    const personId = await join('monitor', '+14035550142', 'admin@example.com', {
      ...CASEY,
      name: 'Ada Admin',
      phone: '403 555 0142',
      email: 'admin@example.com',
    });
    expect(await membershipsFor('admin@example.com')).toEqual([{ role: 'admin' }]);
    expect(await list('monitor')).toEqual([fixture.monitor.id, personId]);

    expect((await removeFromContacts('monitor', personId)).status).toBe(200);
    expect(await membershipsFor('admin@example.com')).toEqual([{ role: 'admin' }]);
  });

  it('refuses to invite an address that already has a Console login other than an Admin', async () => {
    await addUser('mon', 'monitor', 'monitor-token');
    expect(await invite('monitor', '+14035550143', 'mon@example.com')).toEqual({
      kind: 'conflict',
      message: 'mon@example.com already has Console access in this Company.',
    });
  });

  it('refuses a second invitation for the same number under another role', async () => {
    await invite('traveller', NEW_PHONE, null);
    expect(await invite('monitor', NEW_PHONE, null)).toEqual({
      kind: 'conflict',
      message: 'This number or email already has an open invitation for a Traveller. Cancel it first.',
    });
  });

  it('refuses a number an enrolled Monitor already holds', async () => {
    expect(await invite('approver', fixture.monitor.phone, null)).toEqual({
      kind: 'conflict',
      message: duplicatePhoneMessage(fixture.monitor.phone, 'Morgan Monitor'),
    });
  });

  it('takes the login away on removal, and gives it back on a fresh invitation to the same row', async () => {
    const personId = await join('monitor', CASEY_PHONE, 'casey@example.com', CASEY);
    await signInAs('casey@example.com', 'casey-token');

    expect((await removeFromContacts('monitor', personId)).status).toBe(200);
    expect(await membershipsFor('casey@example.com')).toEqual([]);
    expect(await resolveBoardAccess(harness.db, 'casey-token', now)).toMatchObject({
      allowed: false,
      reason: 'no_organization',
    });
    expect(await list('monitor')).toEqual([fixture.monitor.id]);

    const again = await join('monitor', CASEY_PHONE, 'casey@example.com', CASEY);
    expect(again).toBe(personId);
    expect(await list('monitor')).toEqual([fixture.monitor.id, personId]);
    expect(await membershipsFor('casey@example.com')).toEqual([{ role: 'monitor' }]);
  });
});
