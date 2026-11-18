import { describe, expect, it } from 'vitest';

import { isUsableFromAddress } from '@/server/domain/email-address';

/**
 * card:
 *   protects: the From-address rule shared by the Settings form and the API
 *   fails_when: an address a provider would refuse is saved, or a plain or
 *     "Name <address>" form it accepts is refused
 *   no_claim: does not ask a provider whether the domain is verified
 */

describe('isUsableFromAddress', () => {
  it('accepts a plain address and the Name <address> form', () => {
    expect(isUsableFromAddress('alerts@test.co')).toBe(true);
    expect(isUsableFromAddress('Test Co <alerts@test.co>')).toBe(true);
  });

  it('refuses a host with no dot and a malformed bracket form', () => {
    expect(isUsableFromAddress('no-reply@localhost')).toBe(false);
    expect(isUsableFromAddress('x <<>>')).toBe(false);
  });
});
