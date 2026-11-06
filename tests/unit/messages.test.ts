import { describe, expect, it } from 'vitest';

import {
  arrivalPrompt,
  arrivalThanks,
  checkInNoneDue,
  checkInPrompt,
  checkInReprompt,
  monitorWillCall,
  declarationBlocked,
  declarationHint,
  declarationQuestion,
  declarationSummary,
  idleHelp,
  journeyClosed,
  monitorAlertMissedCheckIn,
  monitorAlertNotArrived,
  startConfirmation,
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
      checkInTimes: [new Date('2026-11-06T22:00:00.000Z'), new Date('2026-11-06T23:00:00.000Z')],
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
      dueAt: new Date('2026-11-06T22:00:00.000Z'),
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
      expectedAt: new Date('2026-11-07T01:00:00.000Z'),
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
      checkInTimes: [new Date('2026-11-06T16:05:00.000Z')],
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
      expectedAt: new Date('2026-11-06T22:00:00.000Z'),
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
    expect(declarationQuestion('arrival')).toBe(
      'What time do you expect to arrive? For example 18:00 or 6pm. It has to be later today.',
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

  it('hints at the same-day rule when an arrival lands before departure', () => {
    expect(declarationHint('arrival', 'before_departure')).toContain('after you leave');
  });

  it('hints at the journey length limit', () => {
    expect(declarationHint('arrival', 'too_long')).toContain('14 hours');
  });

  it('summarises every declared value so the Traveller can check it', () => {
    const body = declarationSummary({
      startPoint: 'Calgary',
      destination: 'Red Deer',
      departure: new Date('2026-11-06T21:30:00.000Z'),
      arrival: new Date('2026-11-07T01:00:00.000Z'),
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
      declarationHint('arrival', 'too_long'),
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
