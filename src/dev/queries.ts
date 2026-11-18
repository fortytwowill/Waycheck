import { desc, eq, inArray } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { Executor } from '@/server/db/client';
import {
  checkIn,
  company,
  journey,
  messageLog,
  person,
  type CheckInState,
  type DeclarationStep,
  type JourneyState,
  type MessageDirection,
  type MessageStatus,
  type PersonRole,
} from '@/server/db/schema';
import { maskPhone } from '@/server/log';

/**
 * Read-only queries behind the dev console (docs/DEVTOOLS.md). The console never
 * edits state by hand apart from Simulate, so that it cannot hide a bug in the
 * transition rules; these functions only select.
 *
 * The row limits live here rather than in src/server/config.ts: deleting
 * src/dev/ must leave the rest of the project untouched (acceptance criterion
 * 21), so nothing outside this directory may hold a dev-only constant.
 */

const MESSAGE_ROW_LIMIT = 100;
const JOURNEY_ROW_LIMIT = 20;
const JOB_ROW_LIMIT = 100;

export interface DevMessage {
  readonly id: string;
  readonly createdAt: Date;
  readonly direction: MessageDirection;
  readonly purpose: string;
  readonly body: string;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly error: string | null;
  /** Null for an unknown sender, whose text is logged and ignored. */
  readonly person: string | null;
}

export async function recentMessages(
  exec: Executor,
  limit = MESSAGE_ROW_LIMIT,
): Promise<readonly DevMessage[]> {
  return exec
    .select({
      id: messageLog.id,
      createdAt: messageLog.createdAt,
      direction: messageLog.direction,
      purpose: messageLog.purpose,
      body: messageLog.body,
      status: messageLog.status,
      attempts: messageLog.attempts,
      error: messageLog.error,
      person: person.name,
    })
    .from(messageLog)
    .leftJoin(person, eq(person.id, messageLog.personId))
    .orderBy(desc(messageLog.createdAt))
    .limit(limit);
}

export interface DevCheckIn {
  readonly seq: number;
  readonly total: number;
  readonly dueAt: Date;
  readonly state: CheckInState;
  readonly repliedAt: Date | null;
  readonly flagAlertedAt: Date | null;
}

export interface DevJourney {
  readonly id: string;
  readonly traveller: string;
  readonly state: JourneyState;
  readonly step: DeclarationStep | null;
  readonly startPoint: string | null;
  readonly destination: string | null;
  readonly plannedDeparture: Date | null;
  readonly expectedArrival: Date | null;
  readonly startedAt: Date | null;
  readonly closeReason: string | null;
  readonly checkIns: readonly DevCheckIn[];
}

/**
 * Journeys with their Check-ins, newest first. Two queries rather than one row
 * per Check-in, so a Journey with no Check-in yet still appears and the console
 * does no grouping of a join's repeated columns.
 */
export async function recentJourneys(
  exec: Executor,
  limit = JOURNEY_ROW_LIMIT,
): Promise<readonly DevJourney[]> {
  const journeys = await exec
    .select({
      id: journey.id,
      traveller: person.name,
      state: journey.state,
      step: journey.declarationStep,
      startPoint: journey.startPoint,
      destination: journey.destination,
      plannedDeparture: journey.plannedDeparture,
      expectedArrival: journey.expectedArrival,
      startedAt: journey.startedAt,
      closeReason: journey.closeReason,
    })
    .from(journey)
    .innerJoin(person, eq(person.id, journey.travellerId))
    .orderBy(desc(journey.createdAt))
    .limit(limit);

  if (journeys.length === 0) {
    return [];
  }

  const checkIns = await exec
    .select()
    .from(checkIn)
    .where(
      inArray(
        checkIn.journeyId,
        journeys.map((row) => row.id),
      ),
    )
    .orderBy(checkIn.seq);

  return journeys.map((row) => ({
    ...row,
    checkIns: checkIns
      .filter((c) => c.journeyId === row.id)
      .map((c) => ({
        seq: c.seq,
        total: c.total,
        dueAt: c.dueAt,
        state: c.state,
        repliedAt: c.repliedAt,
        flagAlertedAt: c.flagAlertedAt,
      })),
  }));
}

/**
 * pg-boss owns the `pgboss` schema and creates it when the worker first starts,
 * so these column names are read from another component's table and are parsed
 * rather than trusted.
 */
const jobRowSchema = z.object({
  name: z.string(),
  state: z.string(),
  retry_count: z.coerce.number().int(),
  start_after: z.coerce.date(),
  created_on: z.coerce.date(),
});

export interface DevJob {
  readonly queue: string;
  readonly state: string;
  readonly retries: number;
  readonly startAfter: Date;
  readonly createdOn: Date;
}

/**
 * Either the queue contents, or the reason they cannot be shown. Invariant 1:
 * no silent failure. An empty Jobs tab must be able to say whether the queue is
 * empty or the schema does not exist yet.
 */
export type DevJobs = { readonly rows: readonly DevJob[] } | { readonly unavailable: string };

export async function queuedJobs(exec: Executor, limit = JOB_ROW_LIMIT): Promise<DevJobs> {
  try {
    const result = await exec.execute(sql`
      select name, state, retry_count, start_after, created_on
      from pgboss.job
      order by created_on desc
      limit ${limit}
    `);
    const rows = z.array(jobRowSchema).parse(result);
    return {
      rows: rows.map((row) => ({
        queue: row.name,
        state: row.state,
        retries: row.retry_count,
        startAfter: row.start_after,
        createdOn: row.created_on,
      })),
    };
  } catch (error: unknown) {
    return {
      unavailable:
        error instanceof Error
          ? `${error.message}. The pgboss schema is created the first time bun run worker runs.`
          : 'The pgboss schema could not be read.',
    };
  }
}

export interface DevPerson {
  readonly id: string;
  readonly name: string;
  readonly role: PersonRole;
  /** Masked to the last four digits: the console is a tool, not a directory. */
  readonly phone: string;
}

/** Everyone the Simulate tab can send a text as. */
export async function enrolledPeople(exec: Executor): Promise<readonly DevPerson[]> {
  const rows = await exec
    .select({ id: person.id, name: person.name, role: person.role, phone: person.phone })
    .from(person)
    .orderBy(person.role, person.name);

  return rows.map((row) => ({ ...row, phone: maskPhone(row.phone) }));
}

export interface DevSimulationTarget {
  /** The Company number the simulated text arrives at. */
  readonly to: string;
  /** The person the simulated text comes from. */
  readonly from: string;
}

/**
 * The two numbers a simulated inbound text needs. Returns `undefined` for a
 * person id that is not enrolled, which the route answers with 400 rather than
 * inventing a sender.
 */
export async function findSimulationTarget(
  exec: Executor,
  personId: string,
): Promise<DevSimulationTarget | undefined> {
  const [row] = await exec
    .select({ to: company.smsNumber, from: person.phone })
    .from(person)
    .innerJoin(company, eq(company.id, person.companyId))
    .where(eq(person.id, personId));

  return row;
}

export interface DevConsoleState {
  readonly messages: readonly DevMessage[];
  readonly journeys: readonly DevJourney[];
  readonly jobs: DevJobs;
}

/** Everything the three read-only tabs show, in one round of queries. */
export async function collectConsoleState(exec: Executor): Promise<DevConsoleState> {
  const [messages, journeys, jobs] = await Promise.all([
    recentMessages(exec),
    recentJourneys(exec),
    queuedJobs(exec),
  ]);
  return { messages, journeys, jobs };
}
