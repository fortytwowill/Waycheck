import { and, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Executor } from '../client';
import { company, heartbeat, journey, outage, person, type Outage } from '../schema';

/**
 * Every read and write the Watchdog needs, plus the worker's own heartbeat
 * write. Gathered in one file because they share a single purpose: telling a
 * living system from a dead one.
 *
 * Nothing here goes through pg-boss or the outbox. The Watchdog watches both,
 * so depending on either would make it blind in exactly the case it exists for
 * (`docs/adr/0006-independent-watchdog-and-fail-closed.md`).
 */

/** The worker's row in `heartbeat`. One name per process. */
export const WORKER_PROCESS = 'worker';

/**
 * The Watchdog's own row in `heartbeat`: when it last ran a check. The Live
 * Board counts down from it.
 */
export const WATCHDOG_PROCESS = 'watchdog';

/** Writes this process's beat. Called on a timer by the worker. */
export async function recordBeat(exec: Executor, process: string, now: Date): Promise<void> {
  await exec
    .insert(heartbeat)
    .values({ process, beatAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: heartbeat.process,
      set: { beatAt: now, updatedAt: now },
    });
}

/** The last beat for a process, or null when it has never written one. */
export async function readBeat(exec: Executor, process: string): Promise<Date | null> {
  const [row] = await exec
    .select({ beatAt: heartbeat.beatAt })
    .from(heartbeat)
    .where(eq(heartbeat.process, process));

  return row?.beatAt ?? null;
}

/** The open outage, or `undefined` when Waycheck is not in Degraded Mode. */
export async function findOpenOutage(exec: Executor): Promise<Outage | undefined> {
  const [row] = await exec.select().from(outage).where(isNull(outage.endedAt));
  return row;
}

/**
 * Opens Degraded Mode, or returns the episode already open.
 *
 * The `outage_one_open` index makes a second open row impossible, so a race
 * between two Watchdog cycles resolves to one episode and one set of texts.
 */
export async function openOutage(exec: Executor, reasons: string, now: Date): Promise<Outage> {
  const [row] = await exec
    .insert(outage)
    .values({ startedAt: now, reasons, createdAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning();

  if (row) {
    return row;
  }

  const existing = await findOpenOutage(exec);
  if (!existing) {
    throw new Error('outage: the insert conflicted but no open outage exists');
  }
  return existing;
}

/**
 * Claims the right to email the Admins about an episode. Only the first caller
 * wins, so a Degraded Mode is announced once however many cycles see it.
 */
export async function claimAdminNotice(
  exec: Executor,
  outageId: string,
  now: Date,
): Promise<boolean> {
  const rows = await exec
    .update(outage)
    .set({ adminsEmailedAt: now, updatedAt: now })
    .where(and(eq(outage.id, outageId), isNull(outage.adminsEmailedAt)))
    .returning({ id: outage.id });
  return rows.length > 0;
}

/**
 * Ends an outage. Returns `undefined` when it was already closed, which is how a
 * second cycle learns not to send the recovery texts twice.
 */
export async function closeOutage(
  exec: Executor,
  outageId: string,
  now: Date,
): Promise<Outage | undefined> {
  const [row] = await exec
    .update(outage)
    .set({ endedAt: now, updatedAt: now })
    .where(and(eq(outage.id, outageId), isNull(outage.endedAt)))
    .returning();

  return row;
}

/**
 * Scheduled jobs that should have run before `cutoff` and have not.
 *
 * This reads pg-boss's own table rather than calling pg-boss, because a
 * Watchdog that asked the queue whether the queue was working would believe a
 * stalled queue. `state` and `start_after` are pg-boss's column names; a
 * pg-boss upgrade that renames them breaks this query loudly, which is the
 * failure direction to prefer.
 *
 * Returns 0 when the pg-boss schema does not exist yet: a Watchdog started
 * before the worker's first run has no jobs to be late.
 */
export async function countOverdueJobs(exec: Executor, cutoff: Date): Promise<number> {
  const present = await exec.execute<{ present: boolean }>(
    sql`select to_regclass('pgboss.job') is not null as present`,
  );

  if (present[0]?.present !== true) {
    return 0;
  }

  // The cutoff goes in as an ISO string with an explicit cast. A raw `Date`
  // bound into a hand-written template has no column to take its type from, and
  // the driver rejects it: "The 'string' argument must be of type string".
  const rows = await exec.execute<{ overdue: number }>(
    sql`select count(*)::int as overdue from pgboss.job
        where state in ('created', 'retry')
          and start_after < ${cutoff.toISOString()}::timestamptz`,
  );

  return rows[0]?.overdue ?? 0;
}

/** A Journey being watched right now, with both people the Watchdog must text. */
export interface UnderwayJourney {
  readonly journeyId: string;
  readonly companyId: string;
  readonly companySmsNumber: string;
  readonly travellerId: string;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly monitorId: string;
  readonly monitorName: string;
  readonly monitorPhone: string;
}

/**
 * Every Journey underway. These are the people with something at stake while
 * monitoring is down: the Traveller who believes someone is watching, and the
 * Monitor who believes they would be told.
 */
export async function findUnderwayJourneys(exec: Executor): Promise<readonly UnderwayJourney[]> {
  const traveller = alias(person, 'traveller');
  const monitor = alias(person, 'monitor');

  return exec
    .select({
      journeyId: journey.id,
      companyId: journey.companyId,
      companySmsNumber: company.smsNumber,
      travellerId: traveller.id,
      travellerName: traveller.name,
      travellerPhone: traveller.phone,
      monitorId: monitor.id,
      monitorName: monitor.name,
      monitorPhone: monitor.phone,
    })
    .from(journey)
    .innerJoin(company, eq(company.id, journey.companyId))
    .innerJoin(traveller, eq(traveller.id, journey.travellerId))
    .innerJoin(monitor, eq(monitor.id, journey.monitorId))
    .where(eq(journey.state, 'underway'));
}
