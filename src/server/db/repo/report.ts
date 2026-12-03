import { sql, type SQL } from 'drizzle-orm';

import type {
  ReportCheckIn,
  ReportExtension,
  ReportJourneySummary,
  ReportMessage,
  ReportOutage,
} from '../../domain/report';
import type { Executor } from '../client';
import type { ApprovalState, DenialCause, JourneyState } from '../schema';
import { WATCHDOG_PURPOSES_SQL } from './message-log';
import { toDate, toDateOrNull, type RawTimestamp } from './raw-timestamp';

/**
 * Queries behind the Reports screen and its workbook. Hand-written SQL in the
 * `live-board.ts` style: correlated subselects for the counts, so a Journey is
 * one row. Timestamps go through `raw-timestamp.ts` because `execute` does not
 * parse them.
 *
 * One `finishedFilter` is shared by every sheet so the counts agree.
 */

// ponytail: workbook built in memory; stream rows if a Company's period reaches tens of thousands of messages

export interface ReportRange {
  readonly from: Date | null;
  readonly to: Date | null;
}

/** Finished Journeys of one Company, declared inside the range (end exclusive). */
export function finishedFilter(companyId: string, range: ReportRange): SQL {
  const parts = [
    sql`j.company_id = ${companyId}`,
    sql`j.state in ('arrived', 'cancelled', 'expired')`,
  ];
  // `execute` does not serialise a Date parameter, so instants go in as ISO text.
  if (range.from) parts.push(sql`j.created_at >= ${range.from.toISOString()}::timestamptz`);
  if (range.to) parts.push(sql`j.created_at < ${range.to.toISOString()}::timestamptz`);
  return sql.join(parts, sql` and `);
}

type SummaryRow = {
  journey_id: string;
  declared_at: RawTimestamp;
  traveller_name: string;
  traveller_phone: string;
  monitor_name: string;
  start_point: string | null;
  destination: string | null;
  planned_departure: RawTimestamp | null;
  expected_arrival: RawTimestamp | null;
  started_at: RawTimestamp | null;
  final_expected_arrival: RawTimestamp | null;
  ended_at: RawTimestamp | null;
  state: JourneyState;
  close_reason: string | null;
  closed_by_name: string | null;
  close_note: string | null;
  risk_score: number | null;
  check_ins_total: number;
  check_ins_confirmed: number;
  check_ins_flagged: number;
  extension_count: number;
  undelivered_count: number;
  approvals_approved: number;
  approvals_denied: number;
  approvals_pending: number;
  approvals_withdrawn: number;
};

/** Journey summaries for any `where` over `journey j`, newest declared first. */
export async function selectJourneySummaries(
  exec: Executor,
  where: SQL,
): Promise<readonly ReportJourneySummary[]> {
  const rows = await exec.execute<SummaryRow>(sql`
    select
      j.id                 as journey_id,
      j.created_at         as declared_at,
      t.name               as traveller_name,
      t.phone              as traveller_phone,
      m.name               as monitor_name,
      j.start_point        as start_point,
      j.destination        as destination,
      j.planned_departure  as planned_departure,
      j.expected_arrival   as expected_arrival,
      j.started_at         as started_at,
      coalesce(j.arrival_extended_to, j.started_at + (j.expected_arrival - j.planned_departure))
                           as final_expected_arrival,
      case when j.state = 'arrived' then j.arrived_at
           when j.state in ('cancelled', 'expired') then j.updated_at end
                           as ended_at,
      j.state              as state,
      j.close_reason       as close_reason,
      coalesce(nullif(trim(u.name), ''), u.email) as closed_by_name,
      j.close_note         as close_note,
      j.risk_score         as risk_score,
      (select count(*)::int from check_in c where c.journey_id = j.id) as check_ins_total,
      (select count(*)::int from check_in c
         where c.journey_id = j.id and c.state = 'confirmed') as check_ins_confirmed,
      (select count(*)::int from check_in c
         where c.journey_id = j.id and c.flag_alerted_at is not null) as check_ins_flagged,
      j.extension_count    as extension_count,
      (select count(*)::int from message_log ml
         where ml.journey_id = j.id and ml.direction = 'outbound'
           and ml.status in ('undelivered', 'failed')
           and ml.purpose not in (${WATCHDOG_PURPOSES_SQL})) as undelivered_count,
      (select count(*)::int from approval a where a.journey_id = j.id and a.state = 'approved') as approvals_approved,
      (select count(*)::int from approval a where a.journey_id = j.id and a.state = 'denied') as approvals_denied,
      (select count(*)::int from approval a where a.journey_id = j.id and a.state = 'pending') as approvals_pending,
      (select count(*)::int from approval a where a.journey_id = j.id and a.state = 'withdrawn') as approvals_withdrawn
    from journey j
    join person t on t.id = j.traveller_id
    join person m on m.id = j.monitor_id
    left join auth_user u on u.id = j.closed_by_user_id
    where ${where}
    order by j.created_at desc
  `);

  return rows.map((r) => ({
    journeyId: r.journey_id,
    declaredAt: toDate(r.declared_at),
    travellerName: r.traveller_name,
    travellerPhone: r.traveller_phone,
    monitorName: r.monitor_name,
    startPoint: r.start_point,
    destination: r.destination,
    plannedDeparture: toDateOrNull(r.planned_departure),
    expectedArrival: toDateOrNull(r.expected_arrival),
    startedAt: toDateOrNull(r.started_at),
    finalExpectedArrival: toDateOrNull(r.final_expected_arrival),
    endedAt: toDateOrNull(r.ended_at),
    state: r.state,
    closeReason: r.close_reason,
    closedByName: r.closed_by_name,
    closeNote: r.close_note,
    riskScore: r.risk_score,
    checkInsTotal: r.check_ins_total,
    checkInsConfirmed: r.check_ins_confirmed,
    checkInsFlagged: r.check_ins_flagged,
    extensionCount: r.extension_count,
    undeliveredCount: r.undelivered_count,
    approvalsApproved: r.approvals_approved,
    approvalsDenied: r.approvals_denied,
    approvalsPending: r.approvals_pending,
    approvalsWithdrawn: r.approvals_withdrawn,
  }));
}

export function readReportJourneys(
  exec: Executor,
  companyId: string,
  range: ReportRange,
): Promise<readonly ReportJourneySummary[]> {
  return selectJourneySummaries(exec, finishedFilter(companyId, range));
}

/** Earliest and latest declaration date among a Company's finished Journeys. */
export async function readReportBounds(
  exec: Executor,
  companyId: string,
): Promise<{ earliest: Date; latest: Date } | null> {
  const [row] = await exec.execute<{ earliest: RawTimestamp | null; latest: RawTimestamp | null }>(sql`
    select min(j.created_at) as earliest, max(j.created_at) as latest
    from journey j
    where ${finishedFilter(companyId, { from: null, to: null })}
  `);
  if (!row?.earliest || !row.latest) return null;
  return { earliest: toDate(row.earliest), latest: toDate(row.latest) };
}

export function readCheckInsFor(exec: Executor, where: SQL): Promise<readonly ReportCheckIn[]> {
  return exec
    .execute<{
      journey_id: string;
      traveller_name: string;
      seq: number;
      total: number;
      due_at: RawTimestamp;
      state: string;
      prompt_sent_at: RawTimestamp | null;
      voice_called_at: RawTimestamp | null;
      replied_at: RawTimestamp | null;
      flag_alerted_at: RawTimestamp | null;
      acknowledged_at: RawTimestamp | null;
    }>(sql`
      select c.journey_id, t.name as traveller_name, c.seq, c.total, c.due_at, c.state,
             c.prompt_sent_at, c.voice_called_at, c.replied_at, c.flag_alerted_at, c.acknowledged_at
      from check_in c
      join journey j on j.id = c.journey_id
      join person t on t.id = j.traveller_id
      where ${where}
      order by j.created_at desc, c.seq asc
    `)
    .then((rows) =>
      rows.map((r) => ({
        journeyId: r.journey_id,
        travellerName: r.traveller_name,
        seq: r.seq,
        total: r.total,
        dueAt: toDate(r.due_at),
        state: r.state,
        promptSentAt: toDateOrNull(r.prompt_sent_at),
        voiceCalledAt: toDateOrNull(r.voice_called_at),
        repliedAt: toDateOrNull(r.replied_at),
        flagAlertedAt: toDateOrNull(r.flag_alerted_at),
        acknowledgedAt: toDateOrNull(r.acknowledged_at),
      })),
    );
}

export function readMessagesFor(exec: Executor, where: SQL): Promise<readonly ReportMessage[]> {
  return exec
    .execute<{
      journey_id: string;
      at: RawTimestamp;
      direction: 'inbound' | 'outbound';
      channel: 'sms' | 'voice';
      person_name: string | null;
      person_role: string | null;
      purpose: string;
      status: string;
      attempts: number;
      body: string;
      error: string | null;
    }>(sql`
      select ml.journey_id, ml.created_at as at, ml.direction, ml.channel,
             p.name as person_name, p.role as person_role,
             ml.purpose, ml.status, ml.attempts, ml.body, ml.error
      from message_log ml
      join journey j on j.id = ml.journey_id
      left join person p on p.id = ml.person_id
      where ${where}
      order by j.created_at desc, ml.created_at asc, ml.id asc
    `)
    .then((rows) =>
      rows.map((r) => ({
        journeyId: r.journey_id,
        at: toDate(r.at),
        direction: r.direction,
        channel: r.channel,
        personName: r.person_name,
        personRole: r.person_role,
        purpose: r.purpose,
        status: r.status,
        attempts: r.attempts,
        body: r.body,
        error: r.error,
      })),
    );
}

export function readExtensionsFor(exec: Executor, where: SQL): Promise<readonly ReportExtension[]> {
  return exec
    .execute<{
      journey_id: string;
      traveller_name: string;
      seq: number;
      at: RawTimestamp;
      requested_by_name: string;
      previous_arrival: RawTimestamp;
      new_arrival: RawTimestamp;
      reason: string;
      risk_score_before: number | null;
      risk_score_after: number | null;
      approval_state: ApprovalState | null;
      denial_cause: DenialCause | null;
      asked_at: RawTimestamp | null;
      decided_by_name: string | null;
      decided_at: RawTimestamp | null;
    }>(sql`
      select e.journey_id, t.name as traveller_name, e.seq, e.created_at as at,
             coalesce(nullif(trim(u.name), ''), u.email) as requested_by_name,
             e.previous_arrival, e.new_arrival, e.reason,
             e.risk_score_before, e.risk_score_after,
             a.state as approval_state, a.denial_cause, a.asked_at,
             d.name as decided_by_name, a.decided_at
      from arrival_extension e
      join journey j on j.id = e.journey_id
      join person t on t.id = j.traveller_id
      join auth_user u on u.id = e.requested_by_user_id
      left join approval a on a.arrival_extension_id = e.id
      left join person d on d.id = a.decided_by_person_id
      where ${where}
      order by j.created_at desc, e.seq asc
    `)
    .then((rows) =>
      rows.map((r) => ({
        journeyId: r.journey_id,
        travellerName: r.traveller_name,
        seq: r.seq,
        at: toDate(r.at),
        requestedByName: r.requested_by_name,
        previousArrival: toDate(r.previous_arrival),
        newArrival: toDate(r.new_arrival),
        reason: r.reason,
        riskScoreBefore: r.risk_score_before,
        riskScoreAfter: r.risk_score_after,
        approvalState: r.approval_state,
        denialCause: r.denial_cause,
        askedAt: toDateOrNull(r.asked_at),
        decidedByName: r.decided_by_name,
        decidedAt: toDateOrNull(r.decided_at),
      })),
    );
}

export const readReportCheckIns = (exec: Executor, companyId: string, range: ReportRange) =>
  readCheckInsFor(exec, finishedFilter(companyId, range));
export const readReportMessages = (exec: Executor, companyId: string, range: ReportRange) =>
  readMessagesFor(exec, finishedFilter(companyId, range));
export const readReportExtensions = (exec: Executor, companyId: string, range: ReportRange) =>
  readExtensionsFor(exec, finishedFilter(companyId, range));

/** Platform outages overlapping the range. They are not per Company, so the Report shows them whole. */
export async function readOutagesInRange(
  exec: Executor,
  range: ReportRange,
): Promise<readonly ReportOutage[]> {
  const parts = [sql`true`];
  if (range.to) parts.push(sql`started_at < ${range.to.toISOString()}::timestamptz`);
  if (range.from) parts.push(sql`(ended_at is null or ended_at >= ${range.from.toISOString()}::timestamptz)`);
  const rows = await exec.execute<{
    started_at: RawTimestamp;
    ended_at: RawTimestamp | null;
    reasons: string;
  }>(sql`
    select started_at, ended_at, reasons from outage
    where ${sql.join(parts, sql` and `)}
    order by started_at asc
  `);
  return rows.map((r) => ({
    startedAt: toDate(r.started_at),
    endedAt: toDateOrNull(r.ended_at),
    reasons: r.reasons,
  }));
}
