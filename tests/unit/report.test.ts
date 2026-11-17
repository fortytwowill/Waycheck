import { describe, expect, it } from 'vitest';

import {
  parseReportPeriod,
  periodToRange,
  reportOutcome,
  reportTotals,
  type ReportJourneySummary,
} from '@/server/domain/report';

const ZONE = 'America/Edmonton';

describe('parseReportPeriod', () => {
  // protects: a bad date or a reversed period is refused, not turned into a surprising range
  // fails_when: 2026-02-30 or an end before the start is accepted, or an empty field is not "no limit"
  // no_claim: does not cover the wording of the error
  it.each([
    ['2026-07-01', '2026-07-31', { ok: true, value: { from: '2026-07-01', to: '2026-07-31' } }],
    ['', '', { ok: true, value: { from: null, to: null } }],
    [null, '2026-07-31', { ok: true, value: { from: null, to: '2026-07-31' } }],
    ['2026-02-30', null, { ok: false, error: 'bad_date' }],
    ['July 1', null, { ok: false, error: 'bad_date' }],
    ['2026-08-01', '2026-07-31', { ok: false, error: 'reversed' }],
  ])('reads %s to %s', (from, to, expected) => {
    expect(parseReportPeriod(from, to)).toEqual(expected);
  });
});

describe('periodToRange', () => {
  // protects: the period runs from local midnight to the next local midnight, so a Journey declared at 23:30 local belongs to its own day
  // fails_when: the range is UTC midnight, or the end day is included twice or not at all
  // no_claim: does not cover the fall-back day
  it('is local midnight to the next local midnight in Edmonton', () => {
    const range = periodToRange({ from: '2026-07-15', to: '2026-07-15' }, ZONE);
    expect(range.from?.toISOString()).toBe('2026-07-15T06:00:00.000Z');
    expect(range.to?.toISOString()).toBe('2026-07-16T06:00:00.000Z');
  });

  // protects: an open end stays open, and a month end rolls to the next month
  // fails_when: null becomes a date, or 2026-07-31 does not roll over
  // no_claim: none
  it('leaves open ends open and rolls a month end', () => {
    expect(periodToRange({ from: null, to: null }, ZONE)).toEqual({ from: null, to: null });
    expect(periodToRange({ from: null, to: '2026-07-31' }, ZONE).to?.toISOString()).toBe(
      '2026-08-01T06:00:00.000Z',
    );
  });
});

describe('reportOutcome', () => {
  // protects: a Monitor close is told apart from a Traveller arrival, and live states are not in a Report
  // fails_when: monitor_closed reads as Arrived, or an underway Journey gets an outcome
  // no_claim: does not cover labels
  it('maps finished states and refuses live ones', () => {
    expect(reportOutcome('arrived', 'arrived')).toBe('arrived');
    expect(reportOutcome('arrived', 'monitor_closed')).toBe('monitor_closed');
    expect(reportOutcome('cancelled', 'traveller_cancelled')).toBe('cancelled');
    expect(reportOutcome('expired', 'not_started')).toBe('expired');
    expect(reportOutcome('underway', null)).toBeNull();
  });
});

describe('reportTotals', () => {
  const base: ReportJourneySummary = {
    journeyId: 'j',
    declaredAt: new Date(0),
    travellerName: 'T',
    travellerPhone: '+1',
    monitorName: 'M',
    startPoint: null,
    destination: null,
    plannedDeparture: null,
    expectedArrival: null,
    startedAt: null,
    finalExpectedArrival: null,
    endedAt: null,
    state: 'arrived',
    closeReason: 'arrived',
    closedByName: null,
    closeNote: null,
    riskScore: null,
    checkInsTotal: 2,
    checkInsConfirmed: 2,
    checkInsFlagged: 0,
    extensionCount: 0,
    undeliveredCount: 0,
    approvalsApproved: 0,
    approvalsDenied: 0,
    approvalsPending: 0,
    approvalsWithdrawn: 0,
  };

  // protects: the Reports header agrees with the rows under it
  // fails_when: outcomes are miscounted, or sums skip a row
  // no_claim: does not cover the SQL that produces the rows
  it('counts outcomes and sums the rest', () => {
    const totals = reportTotals([
      base,
      { ...base, state: 'arrived', closeReason: 'monitor_closed', checkInsFlagged: 1, extensionCount: 2, approvalsApproved: 1 },
      { ...base, state: 'cancelled', closeReason: 'traveller_cancelled', checkInsTotal: 0, checkInsConfirmed: 0, undeliveredCount: 3 },
    ]);
    expect(totals).toMatchObject({
      journeys: 3,
      arrived: 1,
      monitorClosed: 1,
      cancelled: 1,
      expired: 0,
      checkInsTotal: 4,
      checkInsConfirmed: 4,
      checkInsFlagged: 1,
      undelivered: 3,
      extensions: 2,
      approvalsApproved: 1,
    });
  });
});
