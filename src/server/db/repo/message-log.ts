import { and, eq, lte, notInArray, sql } from 'drizzle-orm';

import type { Executor } from '../client';
import type { DeliveryStatus } from '../../domain/delivery';
import {
  company,
  messageLog,
  person,
  type MessageChannel,
  type MessageLog,
} from '../schema';

/**
 * Queries against `message_log`. No business rules live here (docs/BACKEND.md
 * layout): the send job decides what a failure means, this file only reads and
 * writes rows.
 *
 * Every function takes the instant it should record, because safety invariant 6
 * injects time. Using the database's `now()` would make the sweep's age test
 * uncontrollable from a test.
 */

export interface OutboundInput {
  readonly companyId: string;
  readonly personId: string;
  readonly journeyId?: string | undefined;
  /** One of the purposes listed in docs/BACKEND.md. */
  readonly purpose: string;
  readonly body: string;
  /** `<purpose>:<entity id>[:<seq>]`. The outbound idempotency key. */
  readonly dedupeKey: string;
  /** Defaults to `sms`. `voice` is the channel switch in the escalation ladder. */
  readonly channel?: MessageChannel | undefined;
}

/**
 * Queues one outbound message. Returns the new row, or `undefined` when the
 * dedupe key is already present: inserting the same key twice is a no-op, so a
 * job that runs twice cannot queue a second text.
 */
export async function insertOutbound(
  exec: Executor,
  input: OutboundInput,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .insert(messageLog)
    .values({
      companyId: input.companyId,
      personId: input.personId,
      journeyId: input.journeyId ?? null,
      direction: 'outbound',
      channel: input.channel ?? 'sms',
      purpose: input.purpose,
      body: input.body,
      status: 'pending',
      dedupeKey: input.dedupeKey,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  return row;
}

export interface InboundInput {
  readonly companyId: string;
  /** Null for a number that is not an enrolled person: logged and ignored. */
  readonly personId: string | null;
  readonly journeyId?: string | undefined;
  readonly body: string;
  readonly providerSid: string;
}

/**
 * Records one inbound text. Returns `undefined` when the provider SID is already
 * present, which is how a redelivered text is recognised and dropped.
 *
 * `onConflictDoNothing` rather than catching the unique violation: a violation
 * would abort the surrounding transaction, and the whole point of this row is to
 * guard the work that follows it in that same transaction.
 */
export async function insertInbound(
  exec: Executor,
  input: InboundInput,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .insert(messageLog)
    .values({
      companyId: input.companyId,
      personId: input.personId,
      journeyId: input.journeyId ?? null,
      direction: 'inbound',
      purpose: 'inbound_text',
      body: input.body,
      status: 'received',
      providerSid: input.providerSid,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  return row;
}

/**
 * The purposes the Watchdog sends outside the outbox.
 *
 * It must not queue its own alerts, because the queue is what it is watching
 * (`docs/adr/0006-independent-watchdog-and-fail-closed.md`), so it writes its
 * row and sends in one step. The outbox's recovery path skips these rows: the
 * worker retrying a Degraded Mode text after the outage has ended would tell a
 * Traveller that monitoring is down when it is back.
 */
export const WATCHDOG_PURPOSES: readonly string[] = [
  'degraded_mode_traveller',
  'degraded_mode_monitor',
  'monitoring_restored_traveller',
  'monitoring_restored_monitor',
];

/**
 * Reserves a row for a send the Watchdog makes itself, and returns it. Returns
 * `undefined` when the dedupe key is taken, which is how one Degraded Mode text
 * per Journey per outage is guaranteed however many cycles run.
 *
 * The row is written before the send, not after, so a Watchdog that dies
 * mid-send still leaves the attempt visible (invariant 1). It is `sending`
 * rather than `pending` so the sweep cannot pick it up as unsent work.
 */
export async function insertDirectSend(
  exec: Executor,
  input: OutboundInput,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .insert(messageLog)
    .values({
      companyId: input.companyId,
      personId: input.personId,
      journeyId: input.journeyId ?? null,
      direction: 'outbound',
      purpose: input.purpose,
      body: input.body,
      status: 'sending',
      dedupeKey: input.dedupeKey,
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  return row;
}

/**
 * Takes ownership of a pending row and counts the attempt. Returns `undefined`
 * when the row is not pending, which is how a second run of the same job, or a
 * second worker, learns that someone else has it.
 */
export async function claimForSending(
  exec: Executor,
  messageId: string,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .update(messageLog)
    .set({
      status: 'sending',
      attempts: sql`${messageLog.attempts} + 1`,
      updatedAt: now,
    })
    .where(and(eq(messageLog.id, messageId), eq(messageLog.status, 'pending')))
    .returning();

  return row;
}

export interface SendTarget {
  readonly fromPhone: string;
  readonly toPhone: string;
  readonly body: string;
}

/** One row by id. Absent when it does not exist. */
export async function findById(exec: Executor, messageId: string): Promise<MessageLog | undefined> {
  const [row] = await exec.select().from(messageLog).where(eq(messageLog.id, messageId));
  return row;
}

/**
 * Marks a sent alert unconfirmed. `SPEC.md` Reliability 1: no receipt within the
 * delivery wait makes it unconfirmed, which is the same state an `undelivered`
 * receipt produces.
 *
 * Conditional on the row still being `sent`, so a receipt that arrives during
 * this job wins and a confirmed alert is never marked unconfirmed.
 */
export async function markUnconfirmed(
  exec: Executor,
  messageId: string,
  error: string,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .update(messageLog)
    .set({ status: 'undelivered', error, updatedAt: now })
    .where(and(eq(messageLog.id, messageId), eq(messageLog.status, 'sent')))
    .returning();

  return row;
}

/** Who the message goes to and from. Absent when the row has no recipient. */
export async function findSendTarget(
  exec: Executor,
  messageId: string,
): Promise<SendTarget | undefined> {
  const [row] = await exec
    .select({
      fromPhone: company.smsNumber,
      toPhone: person.phone,
      body: messageLog.body,
    })
    .from(messageLog)
    .innerJoin(company, eq(company.id, messageLog.companyId))
    .innerJoin(person, eq(person.id, messageLog.personId))
    .where(eq(messageLog.id, messageId));

  return row;
}

/** Records a delivered send. Clears any error left by an earlier attempt. */
export async function markSent(
  exec: Executor,
  messageId: string,
  providerSid: string,
  now: Date,
): Promise<void> {
  await exec
    .update(messageLog)
    .set({ status: 'sent', providerSid, error: null, updatedAt: now })
    .where(eq(messageLog.id, messageId));
}

/** Returns a claimed row to the queue so the retry can take it. */
export async function releaseForRetry(
  exec: Executor,
  messageId: string,
  error: string,
  now: Date,
): Promise<void> {
  await exec
    .update(messageLog)
    .set({ status: 'pending', error, updatedAt: now })
    .where(eq(messageLog.id, messageId));
}

/** Terminal. Invariant 1: the row and an error log are the visible record. */
export async function markFailed(
  exec: Executor,
  messageId: string,
  error: string,
  now: Date,
): Promise<void> {
  await exec
    .update(messageLog)
    .set({ status: 'failed', error, updatedAt: now })
    .where(eq(messageLog.id, messageId));
}

/**
 * Applies a delivery receipt to the row Twilio is reporting on.
 *
 * Returns `undefined` when no row carries that provider SID, or when the row has
 * already reached a terminal status. Twilio can deliver receipts out of order,
 * so a late `sent` must not erase a `delivered` that already arrived, and a
 * replayed receipt must not reopen a `failed` row.
 */
export async function recordDeliveryReceipt(
  exec: Executor,
  providerSid: string,
  status: DeliveryStatus,
  error: string | null,
  now: Date,
): Promise<MessageLog | undefined> {
  const [row] = await exec
    .update(messageLog)
    .set({ status, error, updatedAt: now })
    .where(
      and(
        eq(messageLog.providerSid, providerSid),
        notInArray(messageLog.status, ['delivered', 'undelivered', 'failed']),
      ),
    )
    .returning();

  return row;
}

/**
 * Rows claimed per sweep pass. The sweep runs every minute, so a backlog
 * longer than the bound catches up over consecutive passes instead of one
 * unbounded query. `recoverStrandedClaims` stays unbounded on purpose: a
 * stranded claim pool is bounded by the worker pool that created it.
 */
const SWEEP_BATCH_LIMIT = 500;

/** Pending rows queued at or before `cutoff`, for the sweep to enqueue. */
export async function findPendingOlderThan(
  exec: Executor,
  cutoff: Date,
): Promise<readonly MessageLog[]> {
  return exec
    .select()
    .from(messageLog)
    .where(and(eq(messageLog.status, 'pending'), lte(messageLog.createdAt, cutoff)))
    .limit(SWEEP_BATCH_LIMIT);
}

/**
 * Returns rows whose `sending` claim is older than `cutoff` to `pending`.
 *
 * A worker that claims a row and then dies leaves it in `sending` forever. The
 * message would never go out, and because the state change already committed,
 * nobody would be told. This is the only path that recovers it.
 */
export async function recoverStrandedClaims(
  exec: Executor,
  cutoff: Date,
  now: Date,
): Promise<readonly MessageLog[]> {
  return exec
    .update(messageLog)
    .set({ status: 'pending', updatedAt: now })
    .where(
      and(
        eq(messageLog.status, 'sending'),
        lte(messageLog.updatedAt, cutoff),
        // The Watchdog owns its own rows and does not want them retried later.
        notInArray(messageLog.purpose, [...WATCHDOG_PURPOSES]),
      ),
    )
    .returning();
}
