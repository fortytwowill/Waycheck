import type { Executor } from '../db/client';
import type { Company, Person } from '../db/schema';
import type { Deps } from '../deps';
import type { PendingJob } from '../jobs/queues';
import { queueText } from '../outbox';

/**
 * What both halves of the inbound router share: the declaration flow and the
 * Journey loop. Split out so neither imports the other, and so the reply helper
 * that every branch uses has one definition.
 *
 * Everything here runs inside the caller's transaction and only *collects* jobs;
 * `handleInbound` enqueues them after the commit (safety invariant 2).
 */

export const MS_PER_MINUTE = 60_000;

export interface FlowContext {
  readonly deps: Deps;
  readonly exec: Executor;
  readonly company: Company;
  readonly traveller: Person;
  readonly body: string;
  /** The inbound row this text produced. Outbound dedupe keys hang off it. */
  readonly inboundId: string;
  readonly now: Date;
  readonly jobs: PendingJob[];
}

export function addMinutes(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MS_PER_MINUTE);
}

/**
 * Queues one reply to the Traveller. The dedupe key is the inbound row's id, so
 * re-running the same text can never produce a second copy of the same answer.
 */
export async function reply(
  ctx: FlowContext,
  purpose: string,
  body: string,
  journeyId?: string,
): Promise<void> {
  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: ctx.company.id,
      personId: ctx.traveller.id,
      journeyId,
      purpose,
      body,
      dedupeKey: `${purpose}:${ctx.inboundId}`,
    },
    ctx.now,
  );
}
