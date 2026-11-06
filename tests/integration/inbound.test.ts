import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { messageLog, person } from '@/server/db/schema';
import { handleInbound } from '@/server/inbound/handle-inbound';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: the gate every inbound text passes. Only an enrolled, consenting
 *     Traveller gets an answer, and a text is acted on exactly once however many
 *     times the provider delivers it
 *   fails_when: an unknown number gets a reply, an unmasked number reaches a log
 *     line, a replayed provider SID is processed twice, or a Monitor's text is
 *     treated as a Traveller's answer
 *   no_claim: does not prove Twilio's signature check (a later child issue) and
 *     does not prove the declaration flow itself; that is declaration.test.ts
 */

const START = new Date('2026-11-06T17:00:00.000Z');

let harness: Harness;
let fixture: Fixture;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;
});

function nextSid(): string {
  sid += 1;
  return `SM${String(sid).padStart(4, '0')}`;
}

async function inbound(from: string, body: string, providerSid = nextSid()) {
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from,
    body,
    providerSid,
  });
}

async function outboundRows() {
  return harness.db.select().from(messageLog).where(eq(messageLog.direction, 'outbound'));
}

describe('a sender Waycheck does not know', () => {
  it('gets no reply, and the number never reaches a log line in full', async () => {
    const stranger = '+14035550999';

    const result = await inbound(stranger, 'JOURNEY');

    expect(result).toEqual({ handled: false, reason: 'unknown_sender' });
    expect(await outboundRows()).toHaveLength(0);
    expect(harness.gateway.sent).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);

    const printed = JSON.stringify(harness.logs);
    expect(printed).not.toContain(stranger);
    expect(printed).toContain('***0999');
  });

  it('is logged, so a wrong number is visible rather than silent', async () => {
    await inbound('+14035550999', 'JOURNEY');
    expect(harness.logs.some((record) => record.level === 'info')).toBe(true);
  });

  it('gets no reply when the text arrives at a number no Company owns', async () => {
    const result = await handleInbound(harness.deps, {
      to: '+14035559999',
      from: fixture.traveller.phone,
      body: 'JOURNEY',
      providerSid: nextSid(),
    });

    expect(result).toEqual({ handled: false, reason: 'unknown_sender' });
    expect(await outboundRows()).toHaveLength(0);
  });
});

describe('a text the provider delivers twice', () => {
  it('is processed once: no second Journey and no second reply', async () => {
    const providerSid = 'SMREPLAY';

    const first = await inbound(fixture.traveller.phone, 'JOURNEY', providerSid);
    const before = await outboundRows();

    const second = await inbound(fixture.traveller.phone, 'JOURNEY', providerSid);

    expect(first.handled).toBe(true);
    expect(second).toEqual({ handled: false, reason: 'duplicate' });
    expect(await outboundRows()).toHaveLength(before.length);

    const inboundRows = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.direction, 'inbound'));
    expect(inboundRows).toHaveLength(1);
  });
});

describe('a Monitor texting in', () => {
  it('is logged and ignored in the slice, and gets no reply', async () => {
    const result = await inbound(fixture.monitor.phone, 'OK');

    expect(result).toEqual({ handled: false, reason: 'not_a_traveller' });
    expect(await outboundRows()).toHaveLength(0);

    const inboundRows = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.direction, 'inbound'));
    expect(inboundRows).toHaveLength(1);
    expect(inboundRows[0]?.personId).toBe(fixture.monitor.id);
  });
});

describe('a Traveller who has not consented', () => {
  it('gets no reply, because Waycheck may not monitor them yet', async () => {
    await harness.db
      .update(person)
      .set({ consent: 'pending' })
      .where(eq(person.id, fixture.traveller.id));

    const result = await inbound(fixture.traveller.phone, 'JOURNEY');

    expect(result).toEqual({ handled: false, reason: 'no_consent' });
    expect(await outboundRows()).toHaveLength(0);
    expect(harness.logs.some((record) => record.level === 'warn')).toBe(true);
  });
});

describe('the inbound row itself', () => {
  it('records the text against the person, at the clock instant', async () => {
    await inbound(fixture.traveller.phone, 'JOURNEY', 'SMKEEP');

    const [row] = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.providerSid, 'SMKEEP'));

    expect(row?.direction).toBe('inbound');
    expect(row?.status).toBe('received');
    expect(row?.personId).toBe(fixture.traveller.id);
    expect(row?.companyId).toBe(fixture.company.id);
    expect(row?.body).toBe('JOURNEY');
    expect(row?.createdAt.toISOString()).toBe(START.toISOString());
  });
});
