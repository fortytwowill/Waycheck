import { describe, expect, it } from 'vitest';

import { buildJourneyTimeline, type JourneyDetail } from '@/server/domain/journey-timeline';
import type { ReportJourneySummary } from '@/server/domain/report';

const at = (m: number): Date => new Date(Date.UTC(2026, 6, 15, 16, 0) + m * 60_000);

const journey: ReportJourneySummary = {
  journeyId: 'j1',
  declaredAt: at(-10),
  travellerName: 'Taylor Traveller',
  travellerPhone: '+14035550101',
  monitorName: 'Morgan Monitor',
  startPoint: 'Calgary',
  destination: 'Red Deer',
  plannedDeparture: at(0),
  expectedArrival: at(180),
  startedAt: at(0),
  finalExpectedArrival: at(300),
  endedAt: at(310),
  state: 'arrived',
  closeReason: 'monitor_closed',
  closedByName: 'Morgan Monitor',
  closeNote: 'Called, arrived safe',
  riskScore: 6,
  checkInsTotal: 1,
  checkInsConfirmed: 0,
  checkInsFlagged: 1,
  extensionCount: 1,
  undeliveredCount: 1,
  approvalsApproved: 0,
  approvalsDenied: 1,
  approvalsPending: 0,
  approvalsWithdrawn: 0,
};

const detail: JourneyDetail = {
  journey,
  zone: 'America/Edmonton',
  checkIns: [
    { journeyId: 'j1', travellerName: 'Taylor Traveller', seq: 1, total: 1, dueAt: at(60), state: 'flagged', promptSentAt: at(60), voiceCalledAt: null, repliedAt: null, flagAlertedAt: at(75), acknowledgedAt: null },
  ],
  extensions: [
    {
      journeyId: 'j1', travellerName: 'Taylor Traveller', seq: 1, at: at(170),
      requestedByName: 'Morgan Monitor', previousArrival: at(180), newArrival: at(300),
      reason: 'Traffic at Airdrie', riskScoreBefore: 5, riskScoreAfter: 6,
      approvalState: 'denied', denialCause: 'timeout', askedAt: at(170), decidedByName: null, decidedAt: at(200),
    },
  ],
  messages: [
    { journeyId: 'j1', at: at(75), direction: 'outbound', channel: 'sms', personName: 'Morgan Monitor', personRole: 'monitor', purpose: 'monitor_alert_missed_checkin', status: 'failed', attempts: 5, body: 'Waycheck ALERT: …', error: 'boom' },
    { journeyId: 'j1', at: at(65), direction: 'inbound', channel: 'sms', personName: null, personRole: null, purpose: 'inbound_text', status: 'received', attempts: 0, body: 'OK', error: null },
  ],
};

describe('buildJourneyTimeline', () => {
  // protects: the story of a Monitor-closed Journey with a denied extension and a failed alert reads in time order with the right tone for each step
  // fails_when: entries are out of order, the denial cause is worded wrongly, a failed text is not red, or the close loses its note
  // no_claim: does not cover the dialog's rendering
  it('orders the whole story and marks what went wrong', () => {
    const entries = buildJourneyTimeline(detail);

    expect(entries.map((e) => e.title)).toEqual([
      'Declaration started',
      'Journey started',
      'Text from an unknown number: Reply',
      'Check-in 1 of 1 flagged; the Monitor was alerted',
      'Text to Morgan Monitor (Monitor): Alert: missed Check-in',
      'Arrival Extension by Morgan Monitor',
      'Not approved: no Approver answered',
      'Closed by Morgan Monitor',
    ]);
    const byTitle = Object.fromEntries(entries.map((e) => [e.title, e]));
    expect(byTitle['Text to Morgan Monitor (Monitor): Alert: missed Check-in']).toMatchObject({ tone: 'alert', status: 'failed' });
    expect(byTitle['Not approved: no Approver answered']?.tone).toBe('alert');
    expect(byTitle['Closed by Morgan Monitor']).toMatchObject({ tone: 'good', detail: 'Called, arrived safe' });
    expect(byTitle['Arrival Extension by Morgan Monitor']?.detail).toBe(
      'New expected arrival 15:00 (America/Edmonton). Reason: Traffic at Airdrie. Risk Score 5 → 6.',
    );
  });

  // protects: a Monitor's acknowledgement shows on the timeline, so the record says someone is calling
  // fails_when: an acknowledged Check-in leaves no trace in the story
  // no_claim: does not cover the amber badge on the board
  it('records a Monitor acknowledgement on the timeline', () => {
    const acknowledged = {
      ...detail,
      checkIns: [{ ...detail.checkIns[0]!, state: 'acknowledged', acknowledgedAt: at(80) }],
    };

    expect(buildJourneyTimeline(acknowledged).map((e) => e.title)).toContain(
      'Check-in 1 of 1 acknowledged by the Monitor',
    );
  });

  // protects: a Traveller's own arrival and an approved extension read as good news, a cancel as a warning
  // fails_when: the arrival is worded as a Monitor close
  // no_claim: does not cover expired Journeys
  it('words a Traveller arrival, an approval, and a cancel', () => {
    const arrived = buildJourneyTimeline({
      ...detail,
      journey: { ...journey, closeReason: 'arrived', closedByName: null, closeNote: null },
      extensions: [{ ...detail.extensions[0]!, approvalState: 'approved', denialCause: null, decidedByName: 'Alex Approver' }],
    }).map((e) => e.title);
    expect(arrived).toContain('Approved by Alex Approver');
    expect(arrived).toContain('Arrived: the Traveller confirmed');

    const cancelled = buildJourneyTimeline({
      ...detail,
      journey: { ...journey, state: 'cancelled', closeReason: 'traveller_cancelled' },
    }).at(-1);
    expect(cancelled).toMatchObject({ title: 'Cancelled: Cancelled by the Traveller', tone: 'warning' });
  });
});
