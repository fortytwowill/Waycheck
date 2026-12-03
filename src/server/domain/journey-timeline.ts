import { formatWallTime } from './parse-time';
import {
  closeReasonLabel,
  purposeLabel,
  roleLabel,
  type ReportCheckIn,
  type ReportExtension,
  type ReportJourneySummary,
  type ReportMessage,
} from './report';

/**
 * One Journey's story in time order, for the Timeline dialog: what the Traveller
 * declared, each Check-in, every Arrival Extension and Approval, every text and
 * call, and how it ended. Built from rows the queries already read.
 */

export interface JourneyDetail {
  readonly journey: ReportJourneySummary;
  readonly zone: string;
  readonly checkIns: readonly ReportCheckIn[];
  readonly extensions: readonly ReportExtension[];
  readonly messages: readonly ReportMessage[];
}

export type TimelineTone = 'neutral' | 'good' | 'warning' | 'alert';

export interface TimelineEntry {
  readonly at: Date;
  readonly kind: 'journey' | 'check_in' | 'extension' | 'approval' | 'message';
  readonly title: string;
  readonly detail: string | null;
  readonly status: string | null;
  readonly tone: TimelineTone;
}

function approvalEntry(ext: ReportExtension): TimelineEntry | null {
  if (!ext.approvalState || ext.approvalState === 'pending' || !ext.decidedAt) return null;
  const at = ext.decidedAt;
  const base = { at, kind: 'approval', detail: null, status: null } as const;
  if (ext.approvalState === 'approved') {
    return { ...base, title: `Approved by ${ext.decidedByName ?? 'an Approver'}`, tone: 'good' };
  }
  if (ext.approvalState === 'withdrawn') {
    return { ...base, title: 'Approval request withdrawn: the Journey closed', tone: 'neutral' };
  }
  const title =
    ext.denialCause === 'approver_no'
      ? `Not approved by ${ext.decidedByName ?? 'an Approver'}`
      : ext.denialCause === 'no_approver'
        ? 'Not approved: no Approver is set up'
        : 'Not approved: no Approver answered';
  return { ...base, title, tone: 'alert' };
}

export function buildJourneyTimeline(detail: JourneyDetail): readonly TimelineEntry[] {
  const { journey: j, zone } = detail;
  const entries: TimelineEntry[] = [
    { at: j.declaredAt, kind: 'journey', title: 'Declaration started', detail: null, status: null, tone: 'neutral' },
  ];
  if (j.startedAt) {
    entries.push({ at: j.startedAt, kind: 'journey', title: 'Journey started', detail: null, status: null, tone: 'neutral' });
  }

  for (const c of detail.checkIns) {
    const label = `Check-in ${c.seq} of ${c.total}`;
    if (c.repliedAt) {
      entries.push({ at: c.repliedAt, kind: 'check_in', title: `${label} confirmed`, detail: null, status: null, tone: 'good' });
    }
    if (c.flagAlertedAt) {
      entries.push({
        at: c.flagAlertedAt,
        kind: 'check_in',
        title: `${label} flagged; the Monitor was alerted`,
        detail: null,
        status: null,
        tone: 'alert',
      });
    }
    if (c.acknowledgedAt) {
      entries.push({
        at: c.acknowledgedAt,
        kind: 'check_in',
        title: `${label} acknowledged by the Monitor`,
        detail: null,
        status: null,
        tone: 'neutral',
      });
    }
  }

  for (const e of detail.extensions) {
    entries.push({
      at: e.at,
      kind: 'extension',
      title: `Arrival Extension by ${e.requestedByName}`,
      detail:
        `New expected arrival ${formatWallTime(e.newArrival, zone)} (${zone}). Reason: ${e.reason}. ` +
        `Risk Score ${e.riskScoreBefore ?? '—'} → ${e.riskScoreAfter ?? '—'}.`,
      status: null,
      tone: 'neutral',
    });
    const approval = approvalEntry(e);
    if (approval) entries.push(approval);
  }

  for (const m of detail.messages) {
    const who = m.personName ?? 'an unknown number';
    const role = roleLabel(m.personRole);
    const verb = m.direction === 'inbound' ? 'Text from' : m.channel === 'voice' ? 'Call to' : 'Text to';
    entries.push({
      at: m.at,
      kind: 'message',
      title: `${verb} ${who}${role ? ` (${role})` : ''}: ${purposeLabel(m.purpose)}`,
      detail: m.body,
      status: m.status,
      tone:
        m.status === 'undelivered' || m.status === 'failed'
          ? 'alert'
          : m.purpose.startsWith('monitor_alert_')
            ? 'warning'
            : 'neutral',
    });
  }

  if (j.endedAt) {
    const reason = closeReasonLabel(j.closeReason);
    const end =
      j.state === 'arrived' && j.closeReason === 'monitor_closed'
        ? { title: `Closed by ${j.closedByName ?? 'a Monitor'}`, detail: j.closeNote, tone: 'good' as const }
        : j.state === 'arrived'
          ? { title: 'Arrived: the Traveller confirmed', detail: null, tone: 'good' as const }
          : j.state === 'cancelled'
            ? { title: `Cancelled: ${reason}`, detail: null, tone: 'warning' as const }
            : { title: `Expired: ${reason}`, detail: null, tone: 'warning' as const };
    entries.push({ at: j.endedAt, kind: 'journey', status: null, ...end });
  }

  // Array.prototype.sort is stable, so entries that share an instant keep the order they were added in.
  return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
}
