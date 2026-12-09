import { describe, expect, it } from 'vitest';

import { assessMessaging } from '@/server/domain/messaging-health';

/**
 * card:
 *   protects: the verdict the hourly check stores, in order: the first refusal found is
 *     the one a Monitor is told about, and only a fully working account passes
 *   fails_when: a refusal is reported with the wrong words, or a later check overrides
 *     an earlier one (a suspended account reported as sendable)
 *   no_claim: does not call Twilio; it classifies a probe the gateway already returned
 */

const WORKING = { kind: 'answered', accountStatus: 'active', numberFound: true, smsCapable: true } as const;

describe('assessMessaging', () => {
  it('reports no credentials as a refusal naming Settings', () => {
    expect(assessMessaging({ kind: 'no_credentials' })).toEqual({
      ok: false,
      detail: 'No Twilio credentials are saved in Settings.',
    });
  });

  it('reports an unreachable or refused provider with its reason', () => {
    expect(assessMessaging({ kind: 'failed', reason: 'Authenticate' })).toEqual({
      ok: false,
      detail: 'Twilio could not be reached or refused the credentials: Authenticate',
    });
  });

  it('reports an account that is not active by its status', () => {
    expect(assessMessaging({ ...WORKING, accountStatus: 'suspended' })).toEqual({
      ok: false,
      detail: 'The Twilio account is suspended.',
    });
  });

  it('reports a sending number that is not in the account', () => {
    expect(assessMessaging({ ...WORKING, numberFound: false })).toEqual({
      ok: false,
      detail: 'The sending number is not in the Twilio account.',
    });
  });

  it('reports a number that cannot send SMS', () => {
    expect(assessMessaging({ ...WORKING, smsCapable: false })).toEqual({
      ok: false,
      detail: 'The sending number cannot send SMS.',
    });
  });

  it('passes only when the account is active and the number can send SMS', () => {
    expect(assessMessaging(WORKING)).toEqual({
      ok: true,
      detail: 'Twilio answered: the account is active and the number can send SMS.',
    });
  });

  it('reports the account status before the number, so the first refusal wins', () => {
    const both = { ...WORKING, accountStatus: 'closed', numberFound: false };
    expect(assessMessaging(both).detail).toBe('The Twilio account is closed.');
  });
});
