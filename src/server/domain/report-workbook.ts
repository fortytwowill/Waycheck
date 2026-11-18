import { wallClockAsUtc } from './parse-time';
import {
  closeReasonLabel,
  OUTCOME_LABELS,
  purposeLabel,
  reportOutcome,
  reportTotals,
  roleLabel,
  type ReportCheckIn,
  type ReportExtension,
  type ReportJourneySummary,
  type ReportMessage,
  type ReportOutage,
  type ReportPeriod,
} from './report';

/**
 * The Report as an Excel workbook, described as plain sheets of cells. The
 * library that writes the file is behind `src/server/xlsx.ts`; this module only
 * decides what goes in each cell. Sensitive declared health answers are never
 * included.
 */

/** A `Date` cell holds the local wall clock (see `wallClockAsUtc`): a spreadsheet date has no zone. */
export type WorkbookCell = string | number | Date | null;

export interface WorkbookSheet {
  readonly name: string;
  readonly columns: readonly { readonly header: string; readonly width: number }[];
  readonly rows: readonly (readonly WorkbookCell[])[];
}

export interface WorkbookInput {
  readonly companyName: string;
  readonly zone: string;
  readonly period: ReportPeriod;
  readonly generatedAt: Date;
  readonly journeys: readonly ReportJourneySummary[];
  readonly checkIns: readonly ReportCheckIn[];
  readonly messages: readonly ReportMessage[];
  readonly extensions: readonly ReportExtension[];
  readonly outages: readonly ReportOutage[];
}

const col = (header: string, width: number) => ({ header, width });

export function buildReportWorkbook(input: WorkbookInput): readonly WorkbookSheet[] {
  const { zone } = input;
  const when = (d: Date | null): Date | null => (d === null ? null : wallClockAsUtc(d, zone));
  const t = reportTotals(input.journeys);
  const period =
    input.period.from === null && input.period.to === null
      ? 'All dates'
      : `${input.period.from ?? 'the beginning'} to ${input.period.to ?? 'today'}`;

  const summary: WorkbookSheet = {
    name: 'Summary',
    columns: [col('Item', 34), col('Value', 40)],
    rows: [
      ['Company', input.companyName],
      ['Time zone', zone],
      ['Period', period],
      ['Generated', when(input.generatedAt)],
      ['Journeys', t.journeys],
      ['Arrived', t.arrived],
      ['Closed by Monitor', t.monitorClosed],
      ['Cancelled', t.cancelled],
      ['Expired', t.expired],
      ['Check-ins', t.checkInsTotal],
      ['Check-ins confirmed', t.checkInsConfirmed],
      ['Check-ins flagged', t.checkInsFlagged],
      ['Undelivered messages', t.undelivered],
      ['Arrival Extensions', t.extensions],
      ['Approvals approved', t.approvalsApproved],
      ['Approvals denied', t.approvalsDenied],
      ['Approvals pending', t.approvalsPending],
    ],
  };

  const journeys: WorkbookSheet = {
    name: 'Journeys',
    columns: [
      col('Journey ID', 38), col('Declared', 18), col('Traveller', 22), col('Traveller phone', 16),
      col('Monitor', 22), col('From', 20), col('To', 20), col('Planned departure', 18),
      col('Declared arrival', 18), col('Started', 18), col('Final expected arrival', 22),
      col('Ended', 18), col('Outcome', 18), col('Close reason', 30), col('Closed by', 22),
      col('Close note', 40), col('Risk Score', 10), col('Check-ins', 10), col('Confirmed', 10),
      col('Flagged', 10), col('Arrival Extensions', 18), col('Undelivered messages', 20),
    ],
    rows: input.journeys.map((j) => [
      j.journeyId, when(j.declaredAt), j.travellerName, j.travellerPhone, j.monitorName,
      j.startPoint, j.destination, when(j.plannedDeparture), when(j.expectedArrival),
      when(j.startedAt), when(j.finalExpectedArrival), when(j.endedAt),
      OUTCOME_LABELS[reportOutcome(j.state, j.closeReason) ?? 'expired'],
      closeReasonLabel(j.closeReason), j.closedByName, j.closeNote, j.riskScore,
      j.checkInsTotal, j.checkInsConfirmed, j.checkInsFlagged, j.extensionCount, j.undeliveredCount,
    ]),
  };

  const checkIns: WorkbookSheet = {
    name: 'Check-ins',
    columns: [
      col('Journey ID', 38), col('Traveller', 22), col('Check-in', 10), col('Of', 6),
      col('Due', 18), col('State', 12), col('Asked', 18), col('Voice call', 18),
      col('Answered', 18), col('Monitor alerted', 18),
    ],
    rows: input.checkIns.map((c) => [
      c.journeyId, c.travellerName, c.seq, c.total, when(c.dueAt), c.state,
      when(c.promptSentAt), when(c.voiceCalledAt), when(c.repliedAt), when(c.flagAlertedAt),
    ]),
  };

  const messages: WorkbookSheet = {
    name: 'Messages',
    columns: [
      col('Journey ID', 38), col('Time', 18), col('Direction', 10), col('Channel', 10),
      col('Person', 22), col('Role', 12), col('What', 28), col('Status', 12),
      col('Attempts', 10), col('Message', 60), col('Error', 30),
    ],
    rows: input.messages.map((m) => [
      m.journeyId, when(m.at), m.direction === 'inbound' ? 'In' : 'Out',
      m.channel === 'voice' ? 'Call' : 'Text', m.personName, roleLabel(m.personRole),
      purposeLabel(m.purpose), m.status, m.attempts, m.body, m.error,
    ]),
  };

  const extensions: WorkbookSheet = {
    name: 'Arrival Extensions',
    columns: [
      col('Journey ID', 38), col('Traveller', 22), col('Extension', 10), col('Set at', 18),
      col('Set by', 22), col('Previous arrival', 18), col('New arrival', 18), col('Reason', 50),
      col('Risk before', 12), col('Risk after', 12), col('Approval', 14), col('Asked', 18),
      col('Decided by', 22), col('Decided at', 18),
    ],
    rows: input.extensions.map((e) => [
      e.journeyId, e.travellerName, e.seq, when(e.at), e.requestedByName,
      when(e.previousArrival), when(e.newArrival), e.reason, e.riskScoreBefore, e.riskScoreAfter,
      e.approvalState === null ? 'Not needed' : e.approvalState === 'denied'
        ? `Denied (${e.denialCause ?? 'unknown'})` : e.approvalState,
      when(e.askedAt), e.decidedByName, when(e.decidedAt),
    ]),
  };

  const outages: WorkbookSheet = {
    name: 'Outages',
    columns: [col('Started', 18), col('Ended', 18), col('Reasons', 50)],
    rows: input.outages.map((o) => [when(o.startedAt), when(o.endedAt), o.reasons]),
  };

  return [summary, journeys, checkIns, messages, extensions, outages];
}
