import { describe, expect, it } from 'vitest';

import { isTerminalStatus, mapCallStatus, mapProviderStatus } from '@/server/domain/delivery';

/**
 * Card: `SPEC.md` Reliability 1. An alert counts as delivered only on a
 * "delivered" receipt, and "undelivered" or "failed" makes it unconfirmed.
 *
 * Every status gets its own case because the whole value of this mapping is that
 * "it left" and "it arrived" never blur. A wrong `delivered` is the dangerous
 * direction: it would retire an escalation nobody ever received.
 */

describe('mapProviderStatus', () => {
  it.each(['accepted', 'scheduled', 'queued', 'sending', 'sent'])(
    'treats %s as sent, not as arrived',
    (raw) => {
      expect(mapProviderStatus(raw)).toBe('sent');
    },
  );

  it('treats delivered as delivered', () => {
    expect(mapProviderStatus('delivered')).toBe('delivered');
  });

  it('treats a WhatsApp read receipt as delivered', () => {
    expect(mapProviderStatus('read')).toBe('delivered');
  });

  it('treats undelivered as undelivered, separately from failed', () => {
    expect(mapProviderStatus('undelivered')).toBe('undelivered');
  });

  it.each(['failed', 'canceled'])('treats %s as failed', (raw) => {
    expect(mapProviderStatus(raw)).toBe('failed');
  });

  it('accepts the status in any case, because it arrives as form text', () => {
    expect(mapProviderStatus('DELIVERED')).toBe('delivered');
  });

  it('returns undefined for a status it does not know rather than guessing', () => {
    expect(mapProviderStatus('partially_delivered')).toBeUndefined();
    expect(mapProviderStatus('')).toBeUndefined();
  });
});

describe('mapCallStatus', () => {
  it.each(['queued', 'initiated', 'ringing', 'in-progress'])(
    'treats %s as in flight, not as answered',
    (raw) => {
      expect(mapCallStatus(raw)).toBe('sent');
    },
  );

  it('treats a completed call as delivered: it connected and the words were spoken', () => {
    expect(mapCallStatus('completed')).toBe('delivered');
  });

  it.each(['busy', 'no-answer', 'canceled'])(
    'treats %s as undelivered: the network was reached and nobody took it',
    (raw) => {
      expect(mapCallStatus(raw)).toBe('undelivered');
    },
  );

  it('treats a failed call as failed', () => {
    expect(mapCallStatus('failed')).toBe('failed');
  });

  it('does not read a call status with the message table', () => {
    // `completed` is not a message status at all, and a call's `queued` is in
    // flight. Reading one table with the other would mean a completed call was
    // never recognised as delivered.
    expect(mapProviderStatus('completed')).toBeUndefined();
    expect(mapCallStatus('delivered')).toBeUndefined();
  });

  it('returns undefined for a status it does not know', () => {
    expect(mapCallStatus('whatever')).toBeUndefined();
  });
});

describe('isTerminalStatus', () => {
  it.each(['delivered', 'undelivered', 'failed'] as const)('holds %s terminal', (status) => {
    expect(isTerminalStatus(status)).toBe(true);
  });

  it.each(['pending', 'sending', 'sent', 'received'] as const)('leaves %s open', (status) => {
    expect(isTerminalStatus(status)).toBe(false);
  });
});
