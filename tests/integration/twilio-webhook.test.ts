import { eq } from 'drizzle-orm';
import twilio from 'twilio';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, resetConfigCache } from '@/server/config';
import { askApprover } from '@/server/approval-flow';
import { findApprovalById, insertPendingApproval } from '@/server/db/repo/approval';
import { insertArrivalExtension } from '@/server/db/repo/arrival-extension';
import { insertOutbound } from '@/server/db/repo/message-log';
import { findList } from '@/server/db/repo/person';
import { authUser, fallback, journey, messageLog, person } from '@/server/db/schema';

import { POST as inbound } from '../../app/api/sms/route';
import { POST as receipt } from '../../app/api/sms/status/route';
import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: the Twilio trust boundary. Both webhooks reject an unsigned or
 *     wrongly signed request before reading anything from the body, answer 404
 *     when the deployment is not a Twilio one, and a signed inbound text takes
 *     the same `handleInbound` path a simulated one does. Delivery receipts move
 *     a row to delivered, undelivered or failed, and never move a terminal row
 *   fails_when: a forged request reaches `handleInbound` or moves a row, the
 *     signature is checked against the wrong URL, a receipt for an unknown SID
 *     is treated as an error, a late `sent` erases a `delivered`, an
 *     unrecognised status is guessed at, or the webhook answers on a `fake`
 *     deployment
 *   no_claim: does not prove Twilio's own signing (the test signs with Twilio's
 *     own helper, so it proves the two agree, not that Twilio is correct), and
 *     does not send anything: `TwilioGateway.sendSms` needs a real account and
 *     is exercised by hand
 */

const START = new Date('2026-07-15T16:00:00.000Z');
const AUTH_TOKEN = 'test-auth-token-not-a-real-one';
const BASE_URL = 'https://waycheck.example.com';
const INBOUND_URL = `${BASE_URL}/api/sms`;
const RECEIPT_URL = `${BASE_URL}/api/sms/status`;

/** Twilio's own helper, so a valid signature here is valid by its definition. */
function sign(url: string, params: Readonly<Record<string, string>>): string {
  return twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, { ...params });
}

function request(
  url: string,
  params: Readonly<Record<string, string>>,
  signature: string | null,
): Request {
  const body = new FormData();
  for (const [key, value] of Object.entries(params)) {
    body.append(key, value);
  }

  return new Request(url, {
    method: 'POST',
    body,
    ...(signature === null ? {} : { headers: { 'x-twilio-signature': signature } }),
  });
}

const saved = {
  databaseUrl: process.env.DATABASE_URL,
  provider: process.env.SMS_PROVIDER,
  sid: process.env.TWILIO_ACCOUNT_SID,
  token: process.env.TWILIO_AUTH_TOKEN,
  base: process.env.PUBLIC_BASE_URL,
};

/** Puts the process on a Twilio deployment, the way a restart would. */
function useTwilioDeployment(): void {
  process.env.DATABASE_URL = testDbUrl();
  process.env.SMS_PROVIDER = 'twilio';
  process.env.TWILIO_ACCOUNT_SID = 'AC00000000000000000000000000000000';
  process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
  process.env.PUBLIC_BASE_URL = BASE_URL;
  resetConfigCache();
}

function useFakeDeployment(): void {
  process.env.DATABASE_URL = testDbUrl();
  process.env.SMS_PROVIDER = 'fake';
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.PUBLIC_BASE_URL;
  resetConfigCache();
}

let harness: Harness;
let fixture: Fixture;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  useTwilioDeployment();
});

afterAll(() => {
  process.env.DATABASE_URL = saved.databaseUrl;
  if (saved.provider === undefined) delete process.env.SMS_PROVIDER;
  else process.env.SMS_PROVIDER = saved.provider;
  if (saved.sid === undefined) delete process.env.TWILIO_ACCOUNT_SID;
  else process.env.TWILIO_ACCOUNT_SID = saved.sid;
  if (saved.token === undefined) delete process.env.TWILIO_AUTH_TOKEN;
  else process.env.TWILIO_AUTH_TOKEN = saved.token;
  if (saved.base === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = saved.base;
  resetConfigCache();
});

describe('startup', () => {
  const base = { NODE_ENV: 'development', DATABASE_URL: 'postgres://x/y' } as const;

  it('refuses SMS_PROVIDER=twilio with no credentials', () => {
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'twilio' })).toThrow(ConfigError);
  });

  it('refuses SMS_PROVIDER=twilio with no PUBLIC_BASE_URL, because the signature needs it', () => {
    expect(() =>
      loadConfig({
        ...base,
        SMS_PROVIDER: 'twilio',
        TWILIO_ACCOUNT_SID: 'AC1',
        TWILIO_AUTH_TOKEN: 'tok',
      }),
    ).toThrow(ConfigError);
  });

  it('defaults to the fake gateway, so sending for real is never a side effect', () => {
    expect(loadConfig(base).smsProvider).toBe('fake');
  });
});

describe('the inbound webhook', () => {
  const text = {
    MessageSid: 'SM00000000000000000000000000000001',
    From: '+14035550101',
    To: '+14035550100',
    Body: 'JOURNEY',
  };

  it('answers 404 on a deployment that is not a Twilio one', async () => {
    useFakeDeployment();

    const response = await inbound(request(INBOUND_URL, text, sign(INBOUND_URL, text)));

    expect(response.status).toBe(404);
    expect(await harness.db.select().from(journey)).toEqual([]);
  });

  it('rejects a request with no signature and declares no Journey', async () => {
    const response = await inbound(request(INBOUND_URL, text, null));

    expect(response.status).toBe(403);
    expect(await harness.db.select().from(journey)).toEqual([]);
  });

  it('rejects a signature computed over different fields', async () => {
    const forged = sign(INBOUND_URL, { ...text, Body: 'OK' });

    const response = await inbound(request(INBOUND_URL, text, forged));

    expect(response.status).toBe(403);
    expect(await harness.db.select().from(journey)).toEqual([]);
  });

  it('rejects a signature computed over a different URL', async () => {
    const response = await inbound(
      request(INBOUND_URL, text, sign('https://attacker.example/api/sms', text)),
    );

    expect(response.status).toBe(403);
  });

  it('accepts a signed text and declares a Journey through handleInbound', async () => {
    const response = await inbound(request(INBOUND_URL, text, sign(INBOUND_URL, text)));

    expect(response.status).toBe(204);

    const rows = await harness.db.select().from(journey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('declaring');
    expect(rows[0]?.travellerId).toBe(fixture.traveller.id);
  });

  it('processes a redelivered text once, because the provider SID is unique', async () => {
    const signature = sign(INBOUND_URL, text);

    await inbound(request(INBOUND_URL, text, signature));
    const second = await inbound(request(INBOUND_URL, text, signature));

    expect(second.status).toBe(204);
    expect(await harness.db.select().from(journey)).toHaveLength(1);
  });

  it('rejects a signed request that is missing a field Waycheck needs', async () => {
    const partial = { MessageSid: 'SM2', From: '+14035550101' };

    const response = await inbound(request(INBOUND_URL, partial, sign(INBOUND_URL, partial)));

    expect(response.status).toBe(400);
  });

  // protects: a signed YES from the Approver asked decides the Approval through the real route
  // fails_when: the route answers anything but 204, or the Approval is not approved
  // no_claim: does not cover an Approver who was never asked (approval.test.ts does)
  it('approves a pending Approval on a signed YES from the Approver asked', async () => {
    const approverPhone = '+14035550104';
    await harness.db.insert(authUser).values({
      id: 'auth-monitor',
      name: 'Morgan Monitor',
      email: 'monitor@example.com',
      emailVerified: true,
      createdAt: START,
      updatedAt: START,
    });
    const [alex] = await harness.db
      .insert(person)
      .values({ companyId: fixture.company.id, name: 'Alex Approver', phone: approverPhone, role: 'approver', consent: 'granted' })
      .returning();
    await harness.db.insert(fallback).values({ companyId: fixture.company.id, ladder: 'approver', personId: alex!.id, position: 1 });
    const [underway] = await harness.db
      .insert(journey)
      .values({
        companyId: fixture.company.id,
        travellerId: fixture.traveller.id,
        monitorId: fixture.monitor.id,
        state: 'underway',
        startPoint: 'Calgary',
        destination: 'Red Deer',
        plannedDeparture: START,
        expectedArrival: new Date(START.getTime() + 180 * 60_000),
        handsFree: true,
        startedAt: START,
        lastInboundAt: START,
        createdAt: START,
        updatedAt: START,
      })
      .returning();
    const extension = await insertArrivalExtension(
      harness.db,
      {
        journeyId: underway!.id,
        seq: 1,
        requestedByUserId: 'auth-monitor',
        previousArrival: new Date(START.getTime() + 180 * 60_000),
        newArrival: new Date(START.getTime() + 300 * 60_000),
        reason: 'Traffic at Airdrie',
        riskScoreBefore: 5,
        riskScoreAfter: 6,
      },
      START,
    );
    const pending = await insertPendingApproval(
      harness.db,
      { companyId: fixture.company.id, journeyId: underway!.id, arrivalExtensionId: extension.id },
      START,
    );
    const [entry] = await findList(harness.db, fixture.company.id, 'approver');
    await askApprover({ exec: harness.db, jobs: [], now: START, config: harness.config, log: harness.log }, pending, entry!);

    const yes = { MessageSid: 'SM00000000000000000000000000000002', From: approverPhone, To: '+14035550100', Body: 'YES' };
    const response = await inbound(request(INBOUND_URL, yes, sign(INBOUND_URL, yes)));

    expect(response.status).toBe(204);
    expect((await findApprovalById(harness.db, pending.id))?.state).toBe('approved');
  });
});

describe('delivery receipts', () => {
  const PROVIDER_SID = 'SM000000000000000000000000000000ff';

  /** An outbound row already sent, waiting on its receipt. */
  async function sentRow(): Promise<string> {
    const row = await insertOutbound(
      harness.db,
      {
        companyId: fixture.company.id,
        personId: fixture.monitor.id,
        purpose: 'monitor_alert_missed_checkin',
        body: 'Waycheck ALERT: a test alert.',
        dedupeKey: `monitor_alert_missed_checkin:${PROVIDER_SID}`,
      },
      START,
    );
    if (!row) throw new Error('fixture: the outbound insert returned no row');

    await harness.db
      .update(messageLog)
      .set({ status: 'sent', providerSid: PROVIDER_SID })
      .where(eq(messageLog.id, row.id));

    return row.id;
  }

  async function statusOf(id: string): Promise<string> {
    const [row] = await harness.db.select().from(messageLog).where(eq(messageLog.id, id));
    if (!row) throw new Error('the row vanished');
    return row.status;
  }

  async function post(params: Readonly<Record<string, string>>, signature?: string) {
    return receipt(request(RECEIPT_URL, params, signature ?? sign(RECEIPT_URL, params)));
  }

  it('rejects an unsigned receipt and leaves the row alone', async () => {
    const id = await sentRow();

    const response = await receipt(
      request(RECEIPT_URL, { MessageSid: PROVIDER_SID, MessageStatus: 'delivered' }, null),
    );

    expect(response.status).toBe(403);
    expect(await statusOf(id)).toBe('sent');
  });

  it('records a delivered receipt', async () => {
    const id = await sentRow();

    const response = await post({ MessageSid: PROVIDER_SID, MessageStatus: 'delivered' });

    expect(response.status).toBe(204);
    expect(await statusOf(id)).toBe('delivered');
  });

  it('records an undelivered receipt with the provider error code', async () => {
    const id = await sentRow();

    await post({
      MessageSid: PROVIDER_SID,
      MessageStatus: 'undelivered',
      ErrorCode: '30006',
    });

    const [row] = await harness.db.select().from(messageLog).where(eq(messageLog.id, id));
    expect(row?.status).toBe('undelivered');
    expect(row?.error).toBe('Twilio error 30006');
  });

  it('does not let a late sent receipt erase a delivered one', async () => {
    const id = await sentRow();

    await post({ MessageSid: PROVIDER_SID, MessageStatus: 'delivered' });
    await post({ MessageSid: PROVIDER_SID, MessageStatus: 'sent' });

    expect(await statusOf(id)).toBe('delivered');
  });

  it('ignores a status it does not recognise rather than guessing delivered', async () => {
    const id = await sentRow();

    const response = await post({
      MessageSid: PROVIDER_SID,
      MessageStatus: 'partially_delivered',
    });

    expect(response.status).toBe(204);
    expect(await statusOf(id)).toBe('sent');
  });

  it('records a completed call as delivered, using the call status table', async () => {
    const id = await sentRow();

    // Twilio posts a call receipt to the same URL with different field names.
    const response = await post({ CallSid: PROVIDER_SID, CallStatus: 'completed' });

    expect(response.status).toBe(204);
    expect(await statusOf(id)).toBe('delivered');
  });

  it('records an unanswered call as undelivered, not as failed', async () => {
    const id = await sentRow();

    await post({ CallSid: PROVIDER_SID, CallStatus: 'no-answer' });

    expect(await statusOf(id)).toBe('undelivered');
  });

  it('does not read a call status with the message table', async () => {
    const id = await sentRow();

    // `completed` is not a message status. Read with the wrong table it would be
    // unrecognised and the row would never reach `delivered`.
    await post({ MessageSid: PROVIDER_SID, MessageStatus: 'completed' });

    expect(await statusOf(id)).toBe('sent');
  });

  it('accepts a receipt for a SID it has never seen without failing', async () => {
    const response = await post({ MessageSid: 'SM-unknown', MessageStatus: 'delivered' });

    expect(response.status).toBe(204);
  });
});
