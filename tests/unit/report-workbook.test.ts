import { describe, expect, it } from 'vitest';

import { buildReportWorkbook } from '@/server/domain/report-workbook';
import type { ReportJourneySummary } from '@/server/domain/report';

const journey: ReportJourneySummary = {
  journeyId: 'j1',
  declaredAt: new Date('2026-07-15T16:00:00.000Z'), // 10:00 MDT
  travellerName: '=HYPERLINK("http://x")',
  travellerPhone: '+14035550101',
  monitorName: 'Morgan Monitor',
  startPoint: 'Calgary',
  destination: 'Red Deer',
  plannedDeparture: null,
  expectedArrival: null,
  startedAt: null,
  finalExpectedArrival: null,
  endedAt: null,
  state: 'arrived',
  closeReason: 'monitor_closed',
  closedByName: 'Morgan Monitor',
  closeNote: 'Called',
  riskScore: 6,
  checkInsTotal: 2,
  checkInsConfirmed: 2,
  checkInsFlagged: 0,
  extensionCount: 1,
  undeliveredCount: 0,
  approvalsApproved: 1,
  approvalsDenied: 0,
  approvalsPending: 0,
  approvalsWithdrawn: 0,
};

const sheets = buildReportWorkbook({
  companyName: 'Test Co',
  zone: 'America/Edmonton',
  period: { from: '2026-07-01', to: '2026-07-31' },
  generatedAt: new Date('2026-07-16T00:00:00.000Z'),
  journeys: [journey],
  checkIns: [],
  messages: [],
  extensions: [],
  outages: [],
});

describe('buildReportWorkbook', () => {
  // protects: the six sheets and their first headers, in the order an auditor expects
  // fails_when: a sheet is renamed, dropped or reordered, or a Journey row loses a column its header names
  // no_claim: does not cover the file bytes (reports.test.ts)
  it('has the six sheets, and every row is as wide as its header', () => {
    expect(sheets.map((s) => s.name)).toEqual([
      'Summary', 'Journeys', 'Check-ins', 'Messages', 'Arrival Extensions', 'Outages',
    ]);
    for (const sheet of sheets) {
      for (const row of sheet.rows) expect(row).toHaveLength(sheet.columns.length);
    }
    expect(sheets[1]?.columns.map((c) => c.header).slice(0, 3)).toEqual(['Journey ID', 'Declared', 'Traveller']);
  });

  // protects: a spreadsheet date cell holds the local wall clock, and a Traveller's words stay text
  // fails_when: 10:00 MDT is written as 16:00, or a leading = is turned into a formula type
  // no_claim: does not prove how Excel renders the cell
  it('shifts dates to local wall clock and leaves words as strings', () => {
    const row = sheets[1]!.rows[0]!;
    expect((row[1] as Date).getUTCHours()).toBe(10);
    expect(row[2]).toBe('=HYPERLINK("http://x")');
    expect(typeof row[2]).toBe('string');
    expect(row[12]).toBe('Closed by Monitor');
  });

  // protects: the Summary agrees with the Journeys sheet and names the period
  // fails_when: a total disagrees with the rows, or the period is not stated
  // no_claim: does not cover other periods
  it('puts the period and the totals on the Summary', () => {
    const rows = Object.fromEntries(sheets[0]!.rows.map(([k, v]) => [k, v]));
    expect(rows['Period']).toBe('2026-07-01 to 2026-07-31');
    expect(rows['Journeys']).toBe(1);
    expect(rows['Closed by Monitor']).toBe(1);
    expect(rows['Arrival Extensions']).toBe(1);
  });
});

describe('buildReportWorkbook with every sheet populated', () => {
  const populated = buildReportWorkbook({
    companyName: 'Test Co',
    zone: 'America/Edmonton',
    period: { from: null, to: null },
    generatedAt: new Date('2026-07-16T00:00:00.000Z'),
    journeys: [journey],
    checkIns: [
      { journeyId: 'j1', travellerName: 'T', seq: 1, total: 2, dueAt: new Date('2026-07-15T17:00:00.000Z'), state: 'confirmed', promptSentAt: null, voiceCalledAt: null, repliedAt: new Date('2026-07-15T17:05:00.000Z'), flagAlertedAt: null, acknowledgedAt: null },
    ],
    messages: [
      { journeyId: 'j1', at: new Date('2026-07-15T17:00:00.000Z'), direction: 'inbound', channel: 'sms', personName: 'T', personRole: 'traveller', purpose: 'inbound_text', status: 'received', attempts: 0, body: 'OK', error: null },
      { journeyId: 'j1', at: new Date('2026-07-15T17:01:00.000Z'), direction: 'outbound', channel: 'voice', personName: 'T', personRole: 'traveller', purpose: 'checkin_voice_prompt', status: 'sent', attempts: 1, body: 'call', error: null },
    ],
    extensions: [
      { journeyId: 'j1', travellerName: 'T', seq: 1, at: new Date('2026-07-15T18:00:00.000Z'), requestedByName: 'Morgan', previousArrival: new Date('2026-07-15T19:00:00.000Z'), newArrival: new Date('2026-07-15T21:00:00.000Z'), reason: 'Traffic', riskScoreBefore: 5, riskScoreAfter: 6, approvalState: 'denied', denialCause: 'timeout', askedAt: null, decidedByName: null, decidedAt: null },
      { journeyId: 'j1', travellerName: 'T', seq: 2, at: new Date('2026-07-15T18:30:00.000Z'), requestedByName: 'Morgan', previousArrival: new Date('2026-07-15T21:00:00.000Z'), newArrival: new Date('2026-07-15T22:00:00.000Z'), reason: 'More traffic', riskScoreBefore: 6, riskScoreAfter: 6, approvalState: null, denialCause: null, askedAt: null, decidedByName: null, decidedAt: null },
    ],
    outages: [{ startedAt: new Date('2026-07-15T17:30:00.000Z'), endedAt: null, reasons: 'worker' }],
  });

  // protects: every row on every sheet is as wide as its header, and the labels an auditor reads are words, not codes
  // fails_when: a column is added to a row but not its header, a Direction shows raw, or an extension without Approval is not labelled
  // no_claim: does not cover the file bytes
  it('keeps rows aligned and labels readable', () => {
    for (const sheet of populated) {
      for (const row of sheet.rows) expect(row).toHaveLength(sheet.columns.length);
    }
    const messages = populated[3]!.rows;
    expect(messages.map((r) => [r[2], r[3], r[5], r[6]])).toEqual([
      ['In', 'Text', 'Traveller', 'Reply'],
      ['Out', 'Call', 'Traveller', 'Voice Confirmation'],
    ]);
    const approvals = populated[4]!.rows.map((r) => r[10]);
    expect(approvals).toEqual(['Denied (timeout)', 'Not needed']);
    expect(populated[5]!.rows[0]![1]).toBeNull();
  });
});
