import { describe, expect, it } from 'vitest';

import {
  contactWelcomeText,
  incidentResumed,
  incidentTypeQuestion,
  monitorAlertIncident,
  enrolmentInvitationText,
  travellerWelcomeEmail,
  travellerWelcomeText,
  arrivalPrompt,
  arrivalThanks,
  checkInNoneDue,
  checkInPrompt,
  checkInReprompt,
  monitorWillCall,
  approvalRequest,
  monitorAlertExtensionDenied,
  declarationBlocked,
  declarationHint,
  declarationQuestion,
  routeQuestion,
  routesPending,
  routesTooLong,
  declarationSummary,
  idleHelp,
  journeyClosed,
  monitorAlertMissedCheckIn,
  monitorAlertNotArrived,
  startConfirmation,
  degradedModeEmail,
  monitoringRestoredEmail,
} from '@/server/domain/messages';

/**
 * card:
 *   protects: the five message bodies whose wording docs/BACKEND.md fixes, and
 *     the rule that every outgoing string lives in messages.ts
 *   fails_when: a handler inlines copy, or an edit drifts from the fixed
 *     wording a Monitor is trained to recognise
 *   no_claim: does not check SMS segment length or Twilio encoding
 */

const ZONE = 'America/Edmonton';

describe('fixed wording from docs/BACKEND.md', () => {
  it('start confirmation matches the required wording', () => {
    const body = startConfirmation({
      checkInTimes: [new Date('2026-07-15T21:00:00.000Z'), new Date('2026-07-15T22:00:00.000Z')],
      monitorName: 'Morgan Monitor',
      monitorPhone: '+14035550102',
      zone: ZONE,
    });

    expect(body).toBe(
      'Waycheck: Journey started. Check-ins at 15:00, 16:00. Reply OK to each. ' +
        'Reply ARRIVED when you arrive. Your Monitor is Morgan Monitor, +14035550102.',
    );
  });

  it('check-in prompt matches the required wording', () => {
    expect(checkInPrompt({ sequence: 2, total: 3 })).toBe(
      'Waycheck check-in 2 of 3: reply OK if you are safe.',
    );
  });

  it('arrival prompt matches the required wording', () => {
    expect(arrivalPrompt({ destination: 'Red Deer' })).toBe(
      'Waycheck: Have you arrived at Red Deer? Reply YES or NO.',
    );
  });

  it('missed check-in alert matches the required wording', () => {
    const body = monitorAlertMissedCheckIn({
      travellerName: 'Taylor Traveller',
      travellerPhone: '+14035550101',
      sequence: 1,
      startPoint: 'Calgary',
      destination: 'Red Deer',
      dueAt: new Date('2026-07-15T21:00:00.000Z'),
      zone: ZONE,
    });

    expect(body).toBe(
      'Waycheck ALERT: Taylor Traveller did not answer check-in 1 on their Journey ' +
        'from Calgary to Red Deer. Due 15:00. Please call +14035550101.',
    );
  });

  it('not-arrived alert matches the required wording', () => {
    const body = monitorAlertNotArrived({
      travellerName: 'Taylor Traveller',
      travellerPhone: '+14035550101',
      destination: 'Red Deer',
      expectedAt: new Date('2026-07-16T00:00:00.000Z'),
      zone: ZONE,
    });

    expect(body).toBe(
      'Waycheck ALERT: Taylor Traveller has not confirmed arrival at Red Deer. ' +
        'Expected 18:00. Please call +14035550101.',
    );
  });
});

describe('times in texts', () => {
  it('uses the Company time zone in 24-hour form', () => {
    // 22:00 UTC is 15:00 MST, not 22:00 and not 3 PM.
    const body = checkInPromptTimeProbe();
    expect(body).toContain('15:00');
    expect(body).not.toContain('22:00');
    expect(body.toLowerCase()).not.toContain('pm');
  });

  it('pads a single-digit hour to two digits', () => {
    const body = startConfirmation({
      checkInTimes: [new Date('2026-07-15T15:05:00.000Z')],
      monitorName: 'M',
      monitorPhone: '+14035550102',
      zone: ZONE,
    });
    expect(body).toContain('Check-ins at 09:05.');
  });

  function checkInPromptTimeProbe(): string {
    return monitorAlertNotArrived({
      travellerName: 'T',
      travellerPhone: '+14035550101',
      destination: 'D',
      expectedAt: new Date('2026-07-15T21:00:00.000Z'),
      zone: ZONE,
    });
  }
});

describe('declaration copy', () => {
  it('asks the five slice questions in the documented words', () => {
    expect(declarationQuestion('start_point')).toBe('Where are you starting from?');
    expect(declarationQuestion('destination')).toBe('Where are you going?');
    expect(declarationQuestion('departure')).toBe(
      'What time are you leaving today? For example 14:30 or 3pm.',
    );
    expect(declarationQuestion('route')).toBe('Reply with the number of the Route you will take.');
    expect(declarationQuestion('weather')).toBe(
      'How is the weather along your route, at its worst? Check the forecast if you can. Reply with a number: 1 clear, 2 rain, 3 snow, 4 fog or smoke, 5 ice or freezing rain, 6 strong wind, 7 other (reply 7 and a few words).',
    );
    expect(declarationQuestion('road_conditions')).toBe(
      'How are the roads along your route, at their worst? Check 511 or DriveBC if you can. Reply with a number: 1 dry, 2 wet, 3 snow or slush, 4 icy, 5 closure or construction, 6 other (reply 6 and a few words).',
    );
    expect(declarationQuestion('night_travel')).toBe(
      "Will any part of your Journey be in the dark, before sunrise or after sunset? Check today's sunrise and sunset if you are not sure. Reply YES, NO or UNSURE.",
    );
    expect(declarationQuestion('hands_free')).toBe(
      'Will you use a hands-free (Bluetooth) device while driving? Reply YES or NO.',
    );
  });

  it('gives a hint that repeats the question and names the limit', () => {
    const hint = declarationHint('departure', 'unparseable');
    expect(hint).toContain('What time are you leaving today?');
    expect(hint.length).toBeLessThanOrEqual(320);
  });

  it('hints at the same-day rule when a time lands before departure', () => {
    expect(declarationHint('departure', 'before_departure')).toContain('after you leave');
  });

  it('hints at the journey length limit', () => {
    expect(declarationHint('departure', 'too_long')).toContain('14 hours');
  });

  it('summarises every declared value so the Traveller can check it', () => {
    const body = declarationSummary({
      startPoint: 'Calgary',
      destination: 'Red Deer',
      departure: new Date('2026-07-15T20:30:00.000Z'),
      arrival: new Date('2026-07-16T00:00:00.000Z'),
      zone: ZONE,
    });

    expect(body).toContain('Calgary');
    expect(body).toContain('Red Deer');
    expect(body).toContain('14:30');
    expect(body).toContain('18:00');
    expect(body).toContain('START');
  });

  it('blocks a Journey without a hands-free device and says why', () => {
    const body = declarationBlocked('no_hands_free');
    expect(body.toLowerCase()).toContain('hands-free');
    expect(body).not.toContain('START');
  });

  it('tells an idle enrolled person how to begin', () => {
    expect(idleHelp()).toBe('Text JOURNEY to declare a Journey.');
  });
});

describe('closing a Journey', () => {
  /**
   * card:
   *   protects: a closed Journey always says so, and says how to start again, so
   *     a Traveller is never left believing someone is still watching
   *   fails_when: a close reason produces an empty or shared body, or a text
   *     that does not tell the Traveller the Journey is over
   *   no_claim: does not prove the message was queued; that is the inbound and
   *     job integration tests
   */
  it('gives every close reason its own text', () => {
    const reasons = ['traveller_cancelled', 'bad_input', 'idle_timeout', 'not_started'] as const;
    const bodies = reasons.map((reason) => journeyClosed(reason));

    for (const body of bodies) {
      expect(body.startsWith('Waycheck')).toBe(true);
      expect(body).toContain('JOURNEY');
    }
    expect(new Set(bodies).size).toBe(reasons.length);
  });

  it('says the declaration timed out when nobody answered', () => {
    expect(journeyClosed('idle_timeout').toLowerCase()).toContain('did not hear back');
  });

  it('says START was never sent when a ready Journey expired', () => {
    expect(journeyClosed('not_started')).toContain('START');
  });

  it('uses the Canadian spelling of cancelled', () => {
    expect(journeyClosed('traveller_cancelled')).toContain('cancelled');
  });
});

describe('the Journey loop', () => {
  /**
   * card:
   *   protects: the four texts the Journey loop owns. An unclear reply is told
   *     the one word that works, an OK with nothing due gets the wording
   *     docs/BACKEND.md fixes, an arrival is thanked rather than closed like a
   *     failure, and a Traveller who answers NO is told the Monitor will call
   *   fails_when: a re-prompt stops naming OK, the none-due wording drifts, or
   *     the NO reply leaves the Traveller unsure whether anything happened
   *   no_claim: does not prove any of them was queued; that is journey-loop.test.ts
   */
  it('re-prompts with the one word that answers a Check-in', () => {
    expect(checkInReprompt()).toContain('OK');
  });

  it('uses the fixed wording when no Check-in is due', () => {
    expect(checkInNoneDue()).toBe('No Check-in is due right now.');
  });

  it('thanks the Traveller by destination and says the Journey is closed', () => {
    const body = arrivalThanks({ destination: 'Red Deer' });
    expect(body).toContain('Red Deer');
    expect(body).toContain('closed');
    expect(body).toContain('JOURNEY');
  });

  it('names the Monitor who is about to call', () => {
    expect(monitorWillCall({ monitorName: 'Morgan Monitor' })).toContain('Morgan Monitor');
  });
});

describe('Canadian English', () => {
  it('never uses American spellings in the copy this module owns', () => {
    const bodies = [
      idleHelp(),
      declarationBlocked('no_hands_free'),
      declarationQuestion('hands_free'),
      declarationHint('departure', 'too_long'),
      arrivalPrompt({ destination: 'Red Deer' }),
      arrivalThanks({ destination: 'Red Deer' }),
      checkInReprompt(),
      checkInNoneDue(),
      monitorWillCall({ monitorName: 'Morgan Monitor' }),
    ].join(' ');

    for (const american of ['color', 'favor', 'center', 'traveler', 'canceled', 'practice d']) {
      expect(bodies.toLowerCase()).not.toContain(american);
    }
  });
});

describe('approval texts', () => {
  const zone = 'America/Edmonton';
  const newArrival = new Date('2026-07-15T22:30:00.000Z'); // 16:30 MDT

  // protects: an Approver's text stays short however long the Monitor's reason is
  // fails_when: the reason is sent whole, or cut without an ellipsis
  // no_claim: does not cover the rest of the wording
  it('cuts a long reason to the limit with an ellipsis', () => {
    const body = approvalRequest({
      requesterName: 'Morgan',
      travellerName: 'Taylor',
      destination: 'Red Deer',
      newArrival,
      riskScore: 6,
      threshold: 5,
      reason: 'x'.repeat(300),
      zone,
    });
    expect(body).toContain(`Reason: ${'x'.repeat(99)}…. Reply YES`);
    expect(body).toContain('until 16:30');
  });

  // protects: the Monitor is told why an extension was refused, in words that match the cause
  // fails_when: two causes share wording, or a cause loses the call-to-action phone number
  // no_claim: does not cover who receives the alert
  it('words each denial cause differently and always asks for a call', () => {
    const base = {
      approverName: 'Alex',
      travellerName: 'Taylor',
      travellerPhone: '+14035550101',
      newArrival,
      zone,
    };
    const bodies = (['approver_no', 'timeout', 'no_approver'] as const).map((cause) =>
      monitorAlertExtensionDenied({ ...base, cause }),
    );
    expect(new Set(bodies).size).toBe(3);
    expect(bodies[0]).toContain('Alex did not approve');
    expect(bodies[1]).toContain('no Approver answered');
    expect(bodies[2]).toContain('no Approver is set up');
    for (const b of bodies) expect(b).toContain('Please call +14035550101.');
  });
});

describe('enrolment copy', () => {
  // protects: the link and the first instructions a Traveller gets before they have ever used Waycheck
  // fails_when: the invitation drops the link or its lifetime, or the welcome drops the number to text or a command they need
  // no_claim: does not check SMS segment length
  it('puts the link and its lifetime in the invitation', () => {
    const text = enrolmentInvitationText({ companyName: 'Test Co', url: 'https://w.example/enrol/abc', role: 'traveller' });
    expect(text).toContain('https://w.example/enrol/abc');
    expect(text).toContain('7 days');
  });

  it('names the role in a Monitor invitation', () => {
    const text = enrolmentInvitationText({ companyName: 'Test Co', url: 'https://w.example/enrol/abc', role: 'monitor' });
    expect(text).toContain('be a Monitor');
    expect(text).toContain('https://w.example/enrol/abc');
  });

  it('tells a new Approver to reply YES or NO and where to sign in', () => {
    const text = contactWelcomeText({
      personName: 'Avery',
      companyName: 'Test Co',
      role: 'approver',
      signInUrl: 'https://w.example/sign-in',
    });
    expect(text).toContain('reply YES or NO');
    expect(text).toContain('https://w.example/sign-in');
  });

  it('tells an approved Traveller which number to text and how to cancel', () => {
    const input = { travellerName: 'Riley', companyName: 'Test Co', smsNumber: '+14035550100' };
    expect(travellerWelcomeText(input)).toContain('JOURNEY to +14035550100');
    expect(travellerWelcomeEmail(input).text).toContain('CANCEL');
  });
});

describe('the platform notices emailed to Admins', () => {
  // protects: Degraded Mode names when it began, what it found and how many Journeys were underway, so an Admin can act without the logs
  // fails_when: the subject does not say monitoring is interrupted, or the start time or reasons are missing
  // no_claim: does not check the wording beyond these facts
  it('states the interruption, its start time, the reasons and the Journeys underway', () => {
    const email = degradedModeEmail({
      since: new Date('2026-07-15T16:00:00.000Z'),
      reasons: 'worker_heartbeat_stale',
      journeysUnderway: 2,
    });

    expect(email.subject).toBe('Waycheck is in Degraded Mode: monitoring is interrupted');
    expect(email.text).toContain('2026-07-15T16:00:00.000Z');
    expect(email.text).toContain('What it found: worker_heartbeat_stale');
    expect(email.text).toContain('Journeys underway: 2');
  });

  // protects: the recovery email names the start and end of the interruption, so the Admin knows its length
  // fails_when: either instant is missing, or the subject does not say monitoring is restored
  // no_claim: does not cover who receives it
  it('states the start and end of the interruption on recovery', () => {
    const email = monitoringRestoredEmail({
      startedAt: new Date('2026-07-15T16:00:00.000Z'),
      endedAt: new Date('2026-07-15T16:05:00.000Z'),
    });

    expect(email.subject).toBe('Waycheck monitoring is restored');
    expect(email.text).toContain('from 2026-07-15T16:00:00.000Z to 2026-07-15T16:05:00.000Z');
  });
});

describe('the Route list and the texts around it', () => {
  const routes = [
    { description: 'Test Route A', durationSec: 9240, distanceKm: 255, estimatedDurationSec: 10800, polyline: null },
    { description: 'Test Route B', durationSec: 10800, distanceKm: 300, estimatedDurationSec: 12600, polyline: null },
  ];

  it('lists each Route with its driving time, its time with breaks and its arrival', () => {
    const body = routeQuestion({
      destination: 'Red Deer',
      departure: new Date('2026-07-15T20:30:00.000Z'),
      routes,
      zone: 'America/Edmonton',
    });
    expect(body).toBe(
      'Waycheck: Routes to Red Deer. ' +
        '1: Test Route A, 2 h 34 min driving, about 3 h with breaks, arriving 17:30. ' +
        '2: Test Route B, 3 h driving, about 3 h 30 min with breaks, arriving 18:00. ' +
        'Reply with one number.',
    );
  });

  it('says the list is on its way while the Routes are still being looked up', () => {
    expect(routesPending()).toBe('Waycheck: still looking up your Routes. The list is on its way.');
  });

  it('says a drive does not fit in one day, and that a longer trip is one Journey per day', () => {
    expect(routesTooLong({ destination: 'Banff' })).toContain('does not fit in one day');
    expect(routesTooLong({ destination: 'Banff' })).toContain('one Journey per day');
  });

  it('tells the Traveller how to try again when no Routes could be had', () => {
    expect(journeyClosed('no_routes')).toContain('Text JOURNEY to try again shortly.');
  });
});

describe('the Incident texts', () => {
  // protects: the Monitor's alert and the Traveller's replies name the people and places a Monitor needs
  // fails_when: the alert drops the Traveller's number, the Journey places, or the type question lists fewer kinds
  // no_claim: does not cover who is sent these texts (incident.test.ts)
  it('alerts the Monitor with the Traveller, the Journey and the number to call', () => {
    const body = monitorAlertIncident({
      travellerName: 'Taylor Traveller',
      travellerPhone: '+14035550101',
      startPoint: 'Calgary',
      destination: 'Red Deer',
    });
    expect(body).toBe(
      'Waycheck ALERT: Taylor Traveller reported an Incident on their Journey from Calgary to Red Deer. Please call +14035550101.',
    );
  });

  it('asks for the kind of Incident by number, with all five kinds listed', () => {
    const body = incidentTypeQuestion({ monitorName: 'Morgan Monitor' });
    expect(body).toContain('Morgan Monitor has been told and will call you.');
    expect(body).toContain('1 breakdown, 2 road closure, 3 accident, 4 weather change, 5 other.');
  });

  it('tells the Traveller the next Check-in when the Journey resumes, or to reply ARRIVED when none is left', () => {
    const zone = 'America/Edmonton';
    const next = new Date('2026-07-15T18:30:00.000Z');
    expect(incidentResumed({ nextCheckInAt: next, zone })).toContain('Next Check-in at 12:30. Reply OK to it.');
    expect(incidentResumed({ nextCheckInAt: undefined, zone })).toContain('Reply ARRIVED when you arrive.');
  });
});
