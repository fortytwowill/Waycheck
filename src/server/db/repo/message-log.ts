import { and, eq, inArray, isNull, lte, notInArray, sql } from 'drizzle-orm';

import type { Executor } from '../client';
import type { DeliveryStatus } from '../../domain/delivery';
import { assertMessageTransition, messageStatusesInto } from '../../domain/transitions';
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
  /** Null only for a text to someone not enrolled yet; then `toPhone` names the recipient. */
  readonly personId: string | null;
  /** E.164 recipient when `personId` is null (an enrolment invitation). */
  readonly toPhone?: string | undefined;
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
      toPhone: input.toPhone ?? null,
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
 * The Watchdog's purposes as a parameterised SQL list, for `purpose not in (…)`.
 *
 * Built with `sql.join` of individual placeholders rather than bound as one
 * array: the driver sends a JS array as a record, which Postgres refuses with
 * "op ANY/ALL (array) requires array on right side". Every value is still a
 * parameter, never interpolated text.
 */
export const WATCHDOG_PURPOSES_SQL = sql.join(
  WATCHDOG_PURPOSES.map((purpose) => sql`${purpose}`),
  sql`, `,
);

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
    .where(and(eq(messageLog.id, messageId), inArray(messageLog.status, messageStatusesInto('sending'))))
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

/** The Company a provider's message or call belongs to, for checking a Twilio request about it. */
export async function findCompanyIdByProviderSid(
  exec: Executor,
  providerSid: string,
): Promise<string | undefined> {
  const [row] = await exec
    .select({ companyId: messageLog.companyId })
    .from(messageLog)
    .where(eq(messageLog.providerSid, providerSid));
  return row?.companyId;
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
    .where(and(eq(messageLog.id, messageId), inArray(messageLog.status, messageStatusesInto('undelivered'))))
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
      toPhone: sql<string | null>`coalesce(${person.phone}, ${messageLog.toPhone})`,
      body: messageLog.body,
    })
    .from(messageLog)
    .innerJoin(company, eq(company.id, messageLog.companyId))
    .leftJoin(person, eq(person.id, messageLog.personId))
    .where(eq(messageLog.id, messageId));

  if (!row || row.toPhone === null) return undefined;
  return { fromPhone: row.fromPhone, toPhone: row.toPhone, body: row.body };
}

/** The claim a worker holds on a row: its id and the `attempts` value its claim produced. */
export type SendClaim = Pick<MessageLog, 'id' | 'attempts'>;

/**
 * Matches the row only while this claim still holds it. The sweep can hand a
 * slow worker's claim to another worker, and that bumps `attempts`, so a stale
 * worker's release or give-up matches nothing instead of undoing the newer send.
 */
function heldBy(claim: SendClaim) {
  return and(
    eq(messageLog.id, claim.id),
    eq(messageLog.status, 'sending'),
    eq(messageLog.attempts, claim.attempts),
  );
}

/**
 * Records a send the gateway accepted. Clears any error left by an earlier
 * attempt. Applies from `pending` as well as `sending`, because a call that
 * outlived its claim still went out and must not be sent again; never applies to
 * a row another worker already recorded or a receipt already settled. Returns
 * whether the row was updated.
 */
export async function markSent(
  exec: Executor,
  messageId: string,
  providerSid: string,
  now: Date,
): Promise<boolean> {
  assertMessageTransition('pending', 'sent');
  assertMessageTransition('sending', 'sent');
  const rows = await exec
    .update(messageLog)
    .set({ status: 'sent', providerSid, error: null, updatedAt: now })
    .where(and(eq(messageLog.id, messageId), inArray(messageLog.status, messageStatusesInto('sent'))))
    .returning({ id: messageLog.id });
  return rows.length > 0;
}

/** Returns a claimed row to the queue so the retry can take it. False when the claim was lost. */
export async function releaseForRetry(
  exec: Executor,
  claim: SendClaim,
  error: string,
  now: Date,
): Promise<boolean> {
  assertMessageTransition('sending', 'pending');
  const rows = await exec
    .update(messageLog)
    .set({ status: 'pending', error, updatedAt: now })
    .where(heldBy(claim))
    .returning({ id: messageLog.id });
  return rows.length > 0;
}

/**
 * Terminal. Invariant 1: the row and an error log are the visible record. False
 * when the claim was lost, because then the row is another worker's to record.
 */
export async function markFailed(
  exec: Executor,
  claim: SendClaim,
  error: string,
  now: Date,
): Promise<boolean> {
  assertMessageTransition('sending', 'failed');
  const rows = await exec
    .update(messageLog)
    .set({ status: 'failed', error, updatedAt: now })
    .where(heldBy(claim))
    .returning({ id: messageLog.id });
  return rows.length > 0;
}

/**
 * Applies a delivery receipt to the row Twilio is reporting on.
 *
 * Returns `undefined` when no row carries that provider SID, or when the row
 * cannot move to `status` under `MESSAGE_EDGES`. Twilio can deliver receipts out
 * of order, so a late `sent` must not erase a `delivered` that already arrived,
 * and a replayed receipt must not reopen a `failed` row: those states have no
 * edge out.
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
        inArray(messageLog.status, messageStatusesInto(status)),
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
        inArray(messageLog.status, messageStatusesInto('pending')),
        lte(messageLog.updatedAt, cutoff),
        // The Watchdog owns its own rows and does not want them retried later.
        notInArray(messageLog.purpose, [...WATCHDOG_PURPOSES]),
      ),
    )
    .returning();
}

/**
 * Ties an inbound text to the Journey it was about. The row is written before
 * the sender's Journey is known, so the flow links it once it has found one;
 * a row already linked is left alone.
 */
export async function linkInboundToJourney(
  exec: Executor,
  messageId: string,
  journeyId: string,
  now: Date,
): Promise<void> {
  await exec
    .update(messageLog)
    .set({ journeyId, updatedAt: now })
    .where(and(eq(messageLog.id, messageId), isNull(messageLog.journeyId)));
}
