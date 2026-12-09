import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { readLiveBoard } from '@/server/db/repo/live-board';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  checkIn,
  incident,
  journey,
  messageLog,
  type CheckIn,
  type Incident,
  type Journey,
  type MessageLog,
} from '@/server/db/schema';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runArrivalPrompt } from '@/server/jobs/handlers/arrival-prompt';
import { runArrivalAlert } from '@/server/jobs/handlers/arrival-alert';
import { runCheckInPrompt } from '@/server/jobs/handlers/checkin-prompt';
import { runCheckInVoiceWindow } from '@/server/jobs/handlers/checkin-voice-window';
import { runCheckInWindow } from '@/server/jobs/handlers/checkin-window';
import { runMessageSend } from '@/server/jobs/handlers/message-send';

import { POST as incidentRoute } from '../../app/api/console/journeys/[journeyId]/incident/route';
import { testDbUrl, createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: an Incident pauses the Journey's timers and alerts the Monitor at once
 *     (`docs/adr/0015`). Nothing timed is texted while it is open; the Monitor's
 *     resume records the overdue Check-ins skipped and asks a due arrival question
 *     at once; close ends the Journey and resolves the Incident with the Monitor's note
 *   fails_when: a timer sends or flags during an open Incident, a second Incident opens
 *     for one Journey, a resume leaves an overdue Check-in to flag, a resume moves
 *     the arrival time, or a Monitor outside the Company or an Approver can resolve one
 *   no_claim: does not cover the text wording (messages.test.ts) or the dialog's markup
 */

// The routes build their own deps; hand them this harness's recording enqueue.
let harness: Harness;
vi.mock('@/server/web-deps', () => ({ webDeps: async () => harness.deps }));

const savedDatabaseUrl = process.env.DATABASE_URL;
afterAll(() => {
  vi.useRealTimers();
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

const START = new Date('2026-07-15T16:00:00.000Z');
const MS_PER_MINUTE = 60_000;
const at = (minutes: number): Date => new Date(START.getTime() + minutes * MS_PER_MINUTE);

let fixture: Fixture;
let sid = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  process.env.DATABASE_URL = testDbUrl();
  resetConfigCache();
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  await harness.db.insert(authOrganization).values({
    id: fixture.company.id,
    name: fixture.company.name,
    slug: 'test-co',
    createdAt: START,
    updatedAt: START,
  });
});

/** An underway 3 h Journey with Check-ins at 60, 120 and 150 minutes. */
async function underway(): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: START,
      expectedArrival: at(180),
      handsFree: true,
      startedAt: START,
      lastInboundAt: START,
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  await harness.db.insert(checkIn).values(
    [60, 120, 150].map((m, i) => ({
      journeyId: row.id,
      seq: i + 1,
      total: 3,
      dueAt: at(m),
      createdAt: START,
      updatedAt: START,
    })),
  );
  return row;
}

async function checkIns(journeyId: string): Promise<CheckIn[]> {
  return harness.db.select().from(checkIn).where(eq(checkIn.journeyId, journeyId)).orderBy(checkIn.seq);
}

async function setState(row: CheckIn, state: CheckIn['state']): Promise<void> {
  await harness.db.update(checkIn).set({ state }).where(eq(checkIn.id, row.id));
}

async function reread(id: string): Promise<Journey> {
  const [row] = await harness.db.select().from(journey).where(eq(journey.id, id));
  return row!;
}

async function incidents(journeyId: string): Promise<Incident[]> {
  return harness.db.select().from(incident).where(eq(incident.journeyId, journeyId));
}

async function outbound(purpose: string): Promise<MessageLog[]> {
  return harness.db
    .select()
    .from(messageLog)
    .where(and(eq(messageLog.direction, 'outbound'), eq(messageLog.purpose, purpose)));
}

async function text(body: string) {
  sid += 1;
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from: fixture.traveller.phone,
    body,
    providerSid: `SM${String(sid).padStart(4, '0')}`,
  });
}

async function enrol(role: string, token: string): Promise<void> {
  const userId = `user-${token}`;
  await harness.db.insert(authUser).values({
    id: userId,
    name: token,
    email: `${token}@example.com`,
    emailVerified: true,
    createdAt: START,
    updatedAt: START,
  });
  await harness.db.insert(authMember).values({
    id: `member-${userId}`,
    organizationId: fixture.company.id,
    userId,
    role,
    createdAt: START,
  });
  await harness.db.insert(authSession).values({
    id: `session-${userId}`,
    token,
    expiresAt: new Date(Date.now() + 60 * MS_PER_MINUTE),
    createdAt: START,
    updatedAt: START,
    userId,
  });
}

function resolve(journeyId: string, body: unknown, token?: string): Promise<Response> {
  const request = new Request(`http://localhost/api/console/journeys/${journeyId}/incident`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost',
      'content-type': 'application/json',
      ...(token ? { cookie: `better-auth.session_token=${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return incidentRoute(request, { params: Promise.resolve({ journeyId }) });
}

describe('reporting an Incident', () => {
  // protects: one Incident per Journey, the Monitor alerted once through the ladder, and the kind recorded
  // fails_when: a second INCIDENT opens another row or alerts again, or a numbered reply is not stored
  // no_claim: does not cover the timers (see the paused Journey tests)
  it('opens one Incident, alerts the Monitor, and asks the kind', async () => {
    const j = await underway();
    harness.clock.set(at(30));

    await text('INCIDENT');

    const rows = await incidents(j.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'open', type: null });
    const alerts = await outbound('monitor_alert_incident');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ personId: fixture.monitor.id, dedupeKey: `monitor_alert_incident:${rows[0]!.id}` });
    expect(await outbound('incident_type_question')).toHaveLength(1);

    await runMessageSend(harness.deps, { messageId: alerts[0]!.id });
    expect(harness.enqueued.some((job) => job.queue === 'message.confirm')).toBe(true);
  });

  // protects: a numbered reply records the kind, and a repeated INCIDENT does not open or alert again
  // fails_when: the kind is lost, a second row or a second Monitor alert is written
  // no_claim: does not cover the Live Board
  it('records the kind from a numbered reply, and a second INCIDENT opens nothing new', async () => {
    const j = await underway();
    harness.clock.set(at(30));
    await text('INCIDENT');
    await text('3');
    expect((await incidents(j.id))[0]?.type).toBe('accident');
    expect(await outbound('incident_type_ack')).toHaveLength(1);

    await text('INCIDENT');
    expect(await incidents(j.id)).toHaveLength(1);
    expect(await outbound('monitor_alert_incident')).toHaveLength(1);
    expect(await outbound('incident_already_open')).toHaveLength(1);
  });

  // protects: an Incident is only for an underway Journey; a ready one stays as it was
  // fails_when: INCIDENT on a ready Journey opens a row
  // no_claim: does not cover what a ready Journey says to other texts
  it('does nothing with INCIDENT on a Journey that has not started', async () => {
    const [ready] = await harness.db
      .insert(journey)
      .values({
        companyId: fixture.company.id,
        travellerId: fixture.traveller.id,
        monitorId: fixture.monitor.id,
        state: 'ready',
        startPoint: 'Calgary',
        destination: 'Red Deer',
        plannedDeparture: START,
        expectedArrival: at(180),
        handsFree: true,
      })
      .returning();

    await text('INCIDENT');

    expect(await incidents(ready!.id)).toHaveLength(0);
  });
});

describe('a paused Journey', () => {
  // protects: while an Incident is open the timer jobs send nothing and flag nothing
  // fails_when: a due prompt is sent, a prompted Check-in is flagged or called, or an arrival question or alert goes out
  // no_claim: does not cover what happens after resume (the resume tests)
  it('sends and flags nothing until the Incident is resolved', async () => {
    const j = await underway();
    const [c1, c2] = await checkIns(j.id);
    harness.clock.set(at(61));
    await text('INCIDENT');
    await setState(c2!, 'prompted');

    harness.clock.set(at(125));
    await runCheckInPrompt(harness.deps, { checkInId: c1!.id });
    await runCheckInWindow(harness.deps, { checkInId: c2!.id });
    await runCheckInVoiceWindow(harness.deps, { checkInId: c2!.id });
    await runArrivalPrompt(harness.deps, { journeyId: j.id });
    harness.clock.set(at(200));
    await runArrivalAlert(harness.deps, { journeyId: j.id });

    expect(await outbound('checkin_prompt')).toHaveLength(0);
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(0);
    expect(await outbound('monitor_alert_not_arrived')).toHaveLength(0);
    expect((await checkIns(j.id)).map((row) => row.state)).toEqual(['scheduled', 'prompted', 'scheduled']);
    expect((await reread(j.id)).arrivalPromptSentAt).toBeNull();
  });
});

describe('the Monitor resolves an Incident', () => {
  // protects: resume skips the overdue and prompted Check-ins, leaves later ones to run, and tells the Traveller once
  // fails_when: an overdue Check-in is flagged after resume, a later one is skipped, or the Traveller hears twice
  // no_claim: does not cover the Console's markup
  it('resumes: the overdue Check-ins are skipped and later ones still run', async () => {
    const j = await underway();
    const [c1, c2, c3] = await checkIns(j.id);
    harness.clock.set(at(61));
    await text('INCIDENT');
    await setState(c2!, 'prompted');
    await enrol('monitor', 'token-monitor');

    harness.clock.set(at(125));
    const response = await resolve(j.id, { note: 'Tyre changed, carrying on', outcome: 'resume' }, 'token-monitor');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ resolved: true, outcome: 'resumed', skipped: 2 });
    const after = await checkIns(j.id);
    expect(after.find((row) => row.id === c1!.id)?.state).toBe('skipped');
    expect(after.find((row) => row.id === c2!.id)?.state).toBe('skipped');
    expect(after.find((row) => row.id === c3!.id)?.state).toBe('scheduled');
    expect(await outbound('incident_resumed')).toHaveLength(1);
    expect((await incidents(j.id))[0]).toMatchObject({ state: 'resolved', resolution: 'resumed', note: 'Tyre changed, carrying on' });

    harness.clock.set(at(150));
    await runCheckInPrompt(harness.deps, { checkInId: c3!.id });
    expect(await outbound('checkin_prompt')).toHaveLength(1);
  });

  // protects: an arrival question that fell due during the Incident is asked as soon as the Monitor resumes; the arrival time does not move
  // fails_when: the question is never re-armed, or the resume moves the arrival time
  // no_claim: does not cover the arrival job's own rules (arrival.test.ts)
  it('asks an arrival question that came due during the Incident, at once', async () => {
    const j = await underway();
    harness.clock.set(at(170));
    await text('INCIDENT');
    harness.clock.set(at(185));
    await enrol('monitor', 'token-monitor');

    const response = await resolve(j.id, { note: 'Stopped for lunch', outcome: 'resume' }, 'token-monitor');
    expect(response.status).toBe(200);

    const armed = harness.enqueued.find((job) => job.queue === 'arrival.prompt');
    expect(armed?.options?.startAfter?.getTime()).toBe(at(185).getTime());
    await runArrivalPrompt(harness.deps, { journeyId: j.id });
    expect(await outbound('arrival_prompt')).toHaveLength(1);
    expect((await reread(j.id)).expectedArrival?.getTime()).toBe(at(180).getTime());
  });

  // protects: close ends the Journey the way the Monitor's own close does, and resolves the Incident with the note
  // fails_when: the Journey stays underway, the close reason or note is lost, or the Incident stays open
  // no_claim: does not cover the Traveller's closing text (journey-actions.test.ts)
  it('closes: the Journey is arrived and the Incident resolved closed, with the note', async () => {
    const j = await underway();
    harness.clock.set(at(70));
    await text('INCIDENT');
    await enrol('monitor', 'token-monitor');

    const response = await resolve(j.id, { note: 'Called, cannot continue', outcome: 'close' }, 'token-monitor');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ resolved: true, outcome: 'closed' });
    const closed = await reread(j.id);
    expect(closed).toMatchObject({ state: 'arrived', closeReason: 'monitor_closed', closeNote: 'Called, cannot continue' });
    expect((await incidents(j.id))[0]).toMatchObject({ state: 'resolved', resolution: 'closed' });
  });

  // protects: the route's gate: an empty note, an Approver, and a Journey with no open Incident are each refused
  // fails_when: any of the three is accepted
  // no_claim: does not cover the access rules for the close route (console-journeys.test.ts)
  it('refuses an empty note, an Approver, and a Journey with no open Incident', async () => {
    const j = await underway();
    await enrol('monitor', 'token-monitor');
    await enrol('approver', 'token-approver');
    harness.clock.set(at(70));
    await text('INCIDENT');

    expect((await resolve(j.id, { note: '   ', outcome: 'resume' }, 'token-monitor')).status).toBe(400);
    expect((await resolve(j.id, { note: 'ok', outcome: 'resume' }, 'token-approver')).status).toBe(403);

    await resolve(j.id, { note: 'Resumed', outcome: 'resume' }, 'token-monitor');
    expect((await resolve(j.id, { note: 'Again', outcome: 'resume' }, 'token-monitor')).status).toBe(409);
  });

  // protects: the Traveller arriving resolves an open Incident as arrived, with no note
  // fails_when: the Incident stays open once the Journey has arrived
  // no_claim: does not cover the arrival thanks text
  it('is resolved as arrived when the Traveller arrives', async () => {
    const j = await underway();
    harness.clock.set(at(70));
    await text('INCIDENT');

    await text('ARRIVED');

    expect((await reread(j.id)).state).toBe('arrived');
    expect((await incidents(j.id))[0]).toMatchObject({ state: 'resolved', resolution: 'arrived', note: null });
  });
});

describe('the Live Board', () => {
  // protects: a Monitor sees an open Incident and its kind on the Journey's row
  // fails_when: the row shows no Incident while one is open, or the kind is missing
  // no_claim: does not cover the badge's colour or the dialog
  it('shows an open Incident and its kind on the row', async () => {
    const j = await underway();
    harness.clock.set(at(30));
    await text('INCIDENT');
    await text('3');

    const board = await readLiveBoard(harness.db, harness.clock.now(), fixture.company.id);

    expect(board.rows.find((row) => row.journeyId === j.id)).toMatchObject({ incidentOpen: true, incidentType: 'accident' });
  });
});
