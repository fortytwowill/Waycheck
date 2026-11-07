import { sql } from 'drizzle-orm';

import { WATCHDOG_PURPOSES } from './message-log';
import { findOpenOutage, readBeat, WORKER_PROCESS } from './watchdog';
import type { Executor } from '../client';

/**
 * What the Live Board shows, in one query per board (`SPEC.md` Reliability 7).
 *
 * There is no HTTP surface for this yet, deliberately. The board lists where
 * people are driving and the numbers to reach them, so it must not be served
 * before Better Auth and the role model exist. This is the data layer, built
 * and tested so the page that follows has nothing to decide.
 */

/** One Journey underway, as the board lists it. */
export interface BoardRow {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly monitorName: string;
  readonly startPoint: string;
  readonly destination: string;
  readonly startedAt: Date;
  readonly expectedArrival: Date;
  /** The most recent Check-in the Traveller answered, or null if none yet. */
  readonly lastCheckInAt: Date | null;
  /** The next Check-in still scheduled, or null once they have all been prompted. */
  readonly nextCheckInDueAt: Date | null;
  /** Check-ins nobody answered through both the text and the call. */
  readonly flaggedCount: number;
  /**
   * Alerts about this Journey that reached nobody: `SPEC.md` shows these in
   * red. Counts terminal failures, and excludes the Watchdog's own Degraded
   * Mode texts, which are not alerts about this Journey.
   */
  readonly undeliveredAlertCount: number;
}

export interface BoardHealthData {
  /** Seconds since the worker's last beat, or null when it has never written one. */
  readonly heartbeatAgeSec: number | null;
  readonly outageOpen: boolean;
  readonly outageSince: Date | null;
}

export interface LiveBoard {
  readonly rows: readonly BoardRow[];
  readonly health: BoardHealthData;
  /** When the data was read, so the page can show its own age. */
  readonly readAt: Date;
}

const MS_PER_SECOND = 1000;

/**
 * The Watchdog's purposes as a parameterised list.
 *
 * Built with `sql.join` of individual placeholders rather than bound as one
 * array: the driver sends a JS array as a record, which Postgres refuses with
 * "op ANY/ALL (array) requires array on right side". Every value is still a
 * parameter, never interpolated text.
 */
const watchdogPurposeList = sql.join(
  WATCHDOG_PURPOSES.map((purpose) => sql`${purpose}`),
  sql`, `,
);

/**
 * Every Journey underway with the Check-in state a Monitor needs at a glance.
 *
 * One query with correlated subselects rather than several round trips: the
 * board refreshes every 15 seconds per viewer, and a row assembled from four
 * queries could show a Check-in as both answered and overdue.
 */
/**
 * A timestamp as it comes back from a hand-written query.
 *
 * Drizzle's query builder parses a timestamptz into a `Date` because it knows
 * the column's type. `execute` does not: a subselect has no column to take a
 * type from, and the value arrives as `2026-07-15 15:40:00+00`. Typing these as
 * `Date` was a lie that would have surfaced as `startedAt.getTime is not a
 * function` on the page, so the conversion is explicit and accepts both shapes.
 */
type RawTimestamp = Date | string;

function toDate(value: RawTimestamp): Date {
  return value instanceof Date ? value : new Date(value);
}

function toDateOrNull(value: RawTimestamp | null): Date | null {
  return value === null ? null : toDate(value);
}

async function readRows(exec: Executor, companyId: string): Promise<readonly BoardRow[]> {
  const rows = await exec.execute<{
    journey_id: string;
    traveller_name: string;
    traveller_phone: string;
    monitor_name: string;
    start_point: string;
    destination: string;
    started_at: RawTimestamp;
    expected_arrival: RawTimestamp;
    last_check_in_at: RawTimestamp | null;
    next_check_in_due_at: RawTimestamp | null;
    flagged_count: number;
    undelivered_alert_count: number;
  }>(sql`
    select
      j.id                as journey_id,
      t.name              as traveller_name,
      t.phone             as traveller_phone,
      m.name              as monitor_name,
      j.start_point       as start_point,
      j.destination       as destination,
      j.started_at        as started_at,
      j.expected_arrival  as expected_arrival,
      (select max(c.replied_at) from check_in c
         where c.journey_id = j.id and c.state = 'confirmed')     as last_check_in_at,
      (select min(c.due_at) from check_in c
         where c.journey_id = j.id and c.state = 'scheduled')     as next_check_in_due_at,
      (select count(*)::int from check_in c
         where c.journey_id = j.id and c.state = 'flagged')       as flagged_count,
      (select count(*)::int from message_log ml
         where ml.journey_id = j.id
           and ml.direction = 'outbound'
           and ml.status in ('undelivered', 'failed')
           and ml.purpose not in (${watchdogPurposeList}))       as undelivered_alert_count
    from journey j
    join person t on t.id = j.traveller_id
    join person m on m.id = j.monitor_id
    where j.state = 'underway'
      and j.company_id = ${companyId}
    order by j.started_at asc
  `);

  return rows.map((row) => ({
    journeyId: row.journey_id,
    travellerName: row.traveller_name,
    travellerPhone: row.traveller_phone,
    monitorName: row.monitor_name,
    startPoint: row.start_point,
    destination: row.destination,
    startedAt: toDate(row.started_at),
    expectedArrival: toDate(row.expected_arrival),
    lastCheckInAt: toDateOrNull(row.last_check_in_at),
    nextCheckInDueAt: toDateOrNull(row.next_check_in_due_at),
    flaggedCount: row.flagged_count,
    undeliveredAlertCount: row.undelivered_alert_count,
  }));
}

/**
 * The whole board. `now` is injected (invariant 6), so the heartbeat age is
 * measured against the caller's clock rather than the database's.
 */
/**
 * The whole board for one Company. `companyId` scopes every row: a Monitor of
 * Company A must never see Company B's Travellers, phones or Journeys. `now`
 * is injected (invariant 6), so the heartbeat age is measured against the
 * caller's clock rather than the database's.
 */
export async function readLiveBoard(
  exec: Executor,
  now: Date,
  companyId: string,
): Promise<LiveBoard> {
  const [rows, beatAt, outage] = await Promise.all([
    readRows(exec, companyId),
    readBeat(exec, WORKER_PROCESS),
    findOpenOutage(exec),
  ]);

  return {
    rows,
    health: {
      heartbeatAgeSec:
        beatAt === null
          ? null
          : Math.max(0, Math.round((now.getTime() - beatAt.getTime()) / MS_PER_SECOND)),
      outageOpen: outage !== undefined,
      outageSince: outage?.startedAt ?? null,
    },
    readAt: now,
  };
}
