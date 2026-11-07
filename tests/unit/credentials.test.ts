import { describe, expect, it } from 'vitest';

import { openCredential, sealCredential } from '@/server/crypto/credentials';
import type { Config } from '@/server/config';

/**
 * Card:
 *   protects: the AES-256-GCM seal around per-Company Twilio tokens. A round
 *     trip returns the plaintext, each seal carries a fresh IV so identical
 *     plaintexts never produce identical rows, and any tampering with the
 *     sealed bytes fails the auth-tag check instead of yielding a wrong
 *     secret.
 *   fails_when: the same plaintext seals to the same bytes (fixed IV), a
 *     flipped byte still decrypts, or a missing key silently produces
 *     garbage instead of an error
 *   no_claim: does not prove the key derivation is KMS-grade (it is a keyed
 *     hash of the environment passphrase — key management itself is a
 *     deployment concern) and does not touch the database
 */

const KEY = 'waycheck-credentials-key-passphrase-0123456789';
const config = { credentialsKey: KEY } as Config;

describe('credential sealing', () => {
  it('round-trips the plaintext through seal and open', () => {
    const token = 'super-secret-twilio-token';
    expect(openCredential(config, sealCredential(config, token))).toBe(token);
  });

  it('produces a different sealed value every time (fresh IV)', () => {
    const first = sealCredential(config, 'same plaintext');
    const second = sealCredential(config, 'same plaintext');
    expect(first).not.toBe(second);
    expect(openCredential(config, first)).toBe('same plaintext');
    expect(openCredential(config, second)).toBe('same plaintext');
  });

  it('fails the auth-tag check when the sealed bytes are tampered with', () => {
    const sealed = Buffer.from(sealCredential(config, 'do not touch me'), 'base64');
    const last = sealed.length - 1;
    sealed[last]! ^= 0xff;
    expect(() =>
      openCredential(config, sealed.toString('base64')),
    ).toThrow();
  });

  it('throws rather than guessing when the key is missing', () => {
    expect(() => sealCredential({ credentialsKey: undefined } as Config, 'x')).toThrow();
  });
});
