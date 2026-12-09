import { sql } from 'drizzle-orm';

import { WATCHDOG_INTERVAL_DEFAULT_SEC } from '../../config';
import { WATCHDOG_PURPOSES_SQL } from './message-log';
import { findMessagingHealth } from './messaging-health';
import { toDate, toDateOrNull, type RawTimestamp } from './raw-timestamp';
import { readWatchdogIntervalSec } from './platform-setting';
import { findOpenOutage, readBeat, WATCHDOG_PROCESS, WORKER_PROCESS } from './watchdog';
import type { Executor } from '../client';
import type { ApprovalState } from '../schema';
import { MS_PER_SECOND } from '../../clock';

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
  /** Flagged Check-ins a Monitor has said they are calling about. Amber on the board. */
  readonly acknowledgedCount: number;
  /**
   * Alerts about this Journey that reached nobody: `SPEC.md` shows these in
   * red. Counts terminal failures, and excludes the Watchdog's own Degraded
   * Mode texts, which are not alerts about this Journey.
   */
  readonly undeliveredAlertCount: number;
  /** Null for a Journey declared before Risk Scores existed. */
  readonly riskScore: number | null;
  /** Arrival Extensions so far; the Expected time already counts them. */
  readonly extensionCount: number;
  /** The newest Approval on the Journey, if an extension ever needed one. */
  readonly approvalState: ApprovalState | null;
  /** An Incident is open on this Journey: the timers are paused (`docs/adr/0015`). */
  readonly incidentOpen: boolean;
  /** What the Traveller said the Incident is; null until they answer. */
  readonly incidentType: string | null;
}

export interface BoardHealthData {
  /** Seconds since the worker's last beat, or null when it has never written one. */
  readonly heartbeatAgeSec: number | null;
  readonly outageOpen: boolean;
  readonly outageSince: Date | null;
  /**
   * Seconds until the Watchdog's next check: its last recorded check plus the
   * interval, minus now. Negative when overdue; null when it has never run.
   */
  readonly watchdogNextCheckInSec: number | null;
  /** The interval set in Settings, which the countdown restarts from. */
  readonly watchdogIntervalSec: number;
  /** Whether the Company's last messaging check failed, so no Journey can start. */
  readonly messagingDown: boolean;
  readonly messagingDetail: string | null;
  /** When the current run of messaging failures began, or null while it passes. */
  readonly messagingSince: Date | null;
}

export interface LiveBoard {
  readonly rows: readonly BoardRow[];
  readonly health: BoardHealthData;
  /** When the data was read, so the page can show its own age. */
  readonly readAt: Date;
}

/**
 * Every Journey underway with the Check-in state a Monitor needs at a glance.
 *
 * One query with correlated subselects rather than several round trips: the
 * board refreshes every 15 seconds per viewer, and a row assembled from four
 * queries could show a Check-in as both answered and overdue.
 */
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
    acknowledged_count: number;
    undelivered_alert_count: number;
    risk_score: number | null;
    extension_count: number;
    approval_state: ApprovalState | null;
    incident_open: boolean;
    incident_type: string | null;
  }>(sql`
    select
      j.id                as journey_id,
      t.name              as traveller_name,
      t.phone             as traveller_phone,
      m.name              as monitor_name,
      j.start_point       as start_point,
      j.destination       as destination,
      j.started_at        as started_at,
      coalesce(j.arrival_extended_to, j.started_at + (j.expected_arrival - j.planned_departure))
                          as expected_arrival,
      j.risk_score        as risk_score,
      j.extension_count   as extension_count,
      (select a.state from approval a where a.journey_id = j.id and a.arrival_extension_id is not null
         order by a.created_at desc limit 1)                      as approval_state,
      (select max(c.replied_at) from check_in c
         where c.journey_id = j.id and c.state = 'confirmed')     as last_check_in_at,
      (select min(c.due_at) from check_in c
         where c.journey_id = j.id and c.state = 'scheduled')     as next_check_in_due_at,
      (select count(*)::int from check_in c
         where c.journey_id = j.id and c.state = 'flagged')       as flagged_count,
      (select count(*)::int from check_in c
         where c.journey_id = j.id and c.state = 'acknowledged')  as acknowledged_count,
      (select count(*)::int from message_log ml
         where ml.journey_id = j.id
           and ml.direction = 'outbound'
           and ml.status in ('undelivered', 'failed')
           and ml.purpose not in (${WATCHDOG_PURPOSES_SQL}))       as undelivered_alert_count,
      exists (select 1 from incident i where i.journey_id = j.id and i.state = 'open')
                                                               as incident_open,
      (select i.type from incident i where i.journey_id = j.id and i.state = 'open')
                                                               as incident_type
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
    acknowledgedCount: row.acknowledged_count,
    undeliveredAlertCount: row.undelivered_alert_count,
    riskScore: row.risk_score,
    extensionCount: row.extension_count,
    approvalState: row.approval_state,
    incidentOpen: row.incident_open,
    incidentType: row.incident_type,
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
  const [rows, beatAt, outage, watchdogBeatAt, storedIntervalSec, messaging] = await Promise.all([
    readRows(exec, companyId),
    readBeat(exec, WORKER_PROCESS),
    findOpenOutage(exec),
    readBeat(exec, WATCHDOG_PROCESS),
    readWatchdogIntervalSec(exec),
    findMessagingHealth(exec, companyId),
  ]);
  const watchdogIntervalSec = storedIntervalSec ?? WATCHDOG_INTERVAL_DEFAULT_SEC;

  return {
    rows,
    health: {
      heartbeatAgeSec:
        beatAt === null
          ? null
          : Math.max(0, Math.round((now.getTime() - beatAt.getTime()) / MS_PER_SECOND)),
      outageOpen: outage !== undefined,
      outageSince: outage?.startedAt ?? null,
      watchdogNextCheckInSec:
        watchdogBeatAt === null
          ? null
          : Math.round(
              (watchdogBeatAt.getTime() + watchdogIntervalSec * MS_PER_SECOND - now.getTime()) /
                MS_PER_SECOND,
            ),
      watchdogIntervalSec,
      messagingDown: messaging?.ok === false,
      messagingDetail: messaging?.ok === false ? messaging.detail : null,
      messagingSince: messaging?.ok === false ? messaging.failingSince : null,
    },
    readAt: now,
  };
}
