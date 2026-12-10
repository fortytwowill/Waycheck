import type { ApprovalState, CloseReason, DenialCause, JourneyState } from '../db/schema';
import { localDayStart } from './parse-time';
import { err, ok, type Result } from './result';

/**
 * What a Report says about finished Journeys (`GLOSSARY.md`: Report). Pure
 * vocabulary, period handling and totals; the queries live in `db/repo/report.ts`.
 */

export const FINISHED_STATES = ['arrived', 'cancelled', 'expired'] as const;

export type ReportOutcome = 'arrived' | 'monitor_closed' | 'cancelled' | 'expired';

/** The outcome of a finished Journey, or null for one still live. */
export function reportOutcome(
  state: JourneyState,
  closeReason: string | null,
): ReportOutcome | null {
  if (state === 'arrived') return closeReason === 'monitor_closed' ? 'monitor_closed' : 'arrived';
  if (state === 'cancelled' || state === 'expired') return state;
  return null;
}

export const OUTCOME_LABELS: Readonly<Record<ReportOutcome, string>> = {
  arrived: 'Arrived',
  monitor_closed: 'Closed by Monitor',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

export const CLOSE_REASON_LABELS: Readonly<Record<CloseReason, string>> = {
  arrived: 'Traveller confirmed arrival',
  monitor_closed: 'Closed by Monitor after a call',
  traveller_cancelled: 'Cancelled by the Traveller',
  no_hands_free: 'No hands-free device',
  idle_timeout: 'Declaration not finished',
  not_started: 'Not started in time',
  bad_input: 'Answers not understood',
  no_routes: 'No Route could be offered',
  approval_denied: 'Not approved before departure',
};

export function closeReasonLabel(reason: string | null): string {
  return reason === null ? 'No reason recorded' : (CLOSE_REASON_LABELS[reason as CloseReason] ?? reason);
}

const PURPOSE_LABELS: Readonly<Record<string, string>> = {
  inbound_text: 'Reply',
  declaration_question: 'Declaration question',
  declaration_hint: 'Declaration hint',
  declaration_summary: 'Declaration summary',
  declaration_blocked: 'Declaration blocked',
  journey_cancelled: 'Journey cancelled',
  journey_expired: 'Journey expired',
  journey_closed_by_monitor: 'Journey closed by Monitor',
  start_confirmation: 'Journey started',
  start_refused_degraded: 'Start refused: monitoring down',
  checkin_prompt: 'Check-in prompt',
  checkin_reprompt: 'Check-in reminder',
  checkin_none_due: 'No Check-in due',
  checkin_voice_prompt: 'Voice Confirmation',
  arrival_prompt: 'Arrival prompt',
  arrival_thanks: 'Arrival thanks',
  arrival_extended: 'Arrival Extension',
  monitor_will_call: 'Monitor will call',
  monitor_arrival_notice: 'Arrival notice',
  monitor_alert_missed_checkin: 'Alert: missed Check-in',
  monitor_alert_not_arrived: 'Alert: not arrived',
  monitor_alert_extension_denied: 'Alert: extension not approved',
  monitor_extension_approved: 'Extension approved',
  approval_request: 'Approval request',
  approval_reprompt: 'Approval reminder',
  approval_answer_ack: 'Approval thanks',
  idle_help: 'Help',
  undelivered_alert: 'Undelivered Alert',
  degraded_mode_traveller: 'Monitoring down',
  degraded_mode_monitor: 'Monitoring down',
  monitoring_restored_traveller: 'Monitoring restored',
  monitoring_restored_monitor: 'Monitoring restored',
  enrolment_invitation: 'Enrolment link',
  traveller_welcome: 'Welcome',
  contact_welcome: 'Welcome',
};

export function purposeLabel(purpose: string): string {
  return PURPOSE_LABELS[purpose] ?? purpose;
}

export const ROLE_LABELS: Readonly<Record<string, string>> = {
  traveller: 'Traveller',
  monitor: 'Monitor',
  approver: 'Approver',
};

export function roleLabel(role: string | null): string | null {
  return role === null ? null : (ROLE_LABELS[role] ?? role);
}

export interface ReportPeriod {
  readonly from: string | null;
  readonly to: string | null;
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

function realDate(value: string): boolean {
  if (!DATE_SHAPE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

/** A period from the query string: both ends optional, an empty string counts as absent. */
export function parseReportPeriod(
  from: string | null,
  to: string | null,
): Result<ReportPeriod, 'bad_date' | 'reversed'> {
  const start = from === '' ? null : from;
  const end = to === '' ? null : to;
  if ((start !== null && !realDate(start)) || (end !== null && !realDate(end))) {
    return err('bad_date');
  }
  if (start !== null && end !== null && start > end) return err('reversed');
  return ok({ from: start, to: end });
}

function nextDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The period as instants: local midnight to the next local midnight, end exclusive. */
export function periodToRange(
  period: ReportPeriod,
  zone: string,
): { from: Date | null; to: Date | null } {
  return {
    from: period.from === null ? null : localDayStart(period.from, zone),
    to: period.to === null ? null : localDayStart(nextDay(period.to), zone),
  };
}

export interface ReportJourneySummary {
  readonly journeyId: string;
  readonly declaredAt: Date;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly monitorName: string;
  readonly startPoint: string | null;
  readonly destination: string | null;
  readonly plannedDeparture: Date | null;
  readonly expectedArrival: Date | null;
  readonly startedAt: Date | null;
  /** Declared duration from the real start, or the latest Arrival Extension. */
  readonly finalExpectedArrival: Date | null;
  readonly endedAt: Date | null;
  readonly state: JourneyState;
  readonly closeReason: string | null;
  readonly closedByName: string | null;
  readonly closeNote: string | null;
  readonly riskScore: number | null;
  readonly checkInsTotal: number;
  readonly checkInsConfirmed: number;
  /** Ever flagged, even if later confirmed: the Monitor was alerted. */
  readonly checkInsFlagged: number;
  readonly extensionCount: number;
  /** Outbound texts that reached nobody, excluding the Watchdog's own. */
  readonly undeliveredCount: number;
  readonly approvalsApproved: number;
  readonly approvalsDenied: number;
  readonly approvalsPending: number;
  readonly approvalsWithdrawn: number;
}

export interface ReportCheckIn {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly seq: number;
  readonly total: number;
  readonly dueAt: Date;
  readonly state: string;
  readonly promptSentAt: Date | null;
  readonly voiceCalledAt: Date | null;
  readonly repliedAt: Date | null;
  readonly flagAlertedAt: Date | null;
  readonly acknowledgedAt: Date | null;
}

export interface ReportMessage {
  readonly journeyId: string;
  readonly at: Date;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: 'sms' | 'voice';
  readonly personName: string | null;
  readonly personRole: string | null;
  readonly purpose: string;
  readonly status: string;
  readonly attempts: number;
  readonly body: string;
  readonly error: string | null;
}

export interface ReportExtension {
  readonly journeyId: string;
  readonly travellerName: string;
  readonly seq: number;
  readonly at: Date;
  readonly requestedByName: string;
  readonly previousArrival: Date;
  readonly newArrival: Date;
  readonly reason: string;
  readonly riskScoreBefore: number | null;
  readonly riskScoreAfter: number | null;
  readonly approvalState: ApprovalState | null;
  readonly denialCause: DenialCause | null;
  readonly askedAt: Date | null;
  readonly decidedByName: string | null;
  readonly decidedAt: Date | null;
}

export interface ReportOutage {
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly reasons: string;
}

export interface ReportTotals {
  readonly journeys: number;
  readonly arrived: number;
  readonly monitorClosed: number;
  readonly cancelled: number;
  readonly expired: number;
  readonly checkInsTotal: number;
  readonly checkInsConfirmed: number;
  readonly checkInsFlagged: number;
  readonly undelivered: number;
  readonly extensions: number;
  readonly approvalsApproved: number;
  readonly approvalsDenied: number;
  readonly approvalsPending: number;
}

export function reportTotals(rows: readonly ReportJourneySummary[]): ReportTotals {
  const count = (outcome: ReportOutcome): number =>
    rows.filter((r) => reportOutcome(r.state, r.closeReason) === outcome).length;
  const sum = (pick: (r: ReportJourneySummary) => number): number =>
    rows.reduce((total, r) => total + pick(r), 0);
  return {
    journeys: rows.length,
    arrived: count('arrived'),
    monitorClosed: count('monitor_closed'),
    cancelled: count('cancelled'),
    expired: count('expired'),
    checkInsTotal: sum((r) => r.checkInsTotal),
    checkInsConfirmed: sum((r) => r.checkInsConfirmed),
    checkInsFlagged: sum((r) => r.checkInsFlagged),
    undelivered: sum((r) => r.undeliveredCount),
    extensions: sum((r) => r.extensionCount),
    approvalsApproved: sum((r) => r.approvalsApproved),
    approvalsDenied: sum((r) => r.approvalsDenied),
    approvalsPending: sum((r) => r.approvalsPending),
  };
}
