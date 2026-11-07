import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import type { Config } from '../config';

/**
 * AES-256-GCM sealing for per-Company secrets (`docs/adr/0001`): the auth
 * token is encrypted under `WAYCHECK_CREDENTIALS_KEY` (any passphrase — the
 * key material is derived from it) and stored base64(iv‖tag‖ciphertext).
 *
 * Tampering fails the auth-tag check and surfaces as a thrown Error, never as
 * a wrong secret.
 */

const IV_BYTES = 12;

function loadKey(config: Config): Buffer {
  const raw = config.credentialsKey;
  if (!raw || raw.length < 16) {
    throw new Error(
      'WAYCHECK_CREDENTIALS_KEY is not set (needs at least 16 characters). ' +
        'Per-Company credentials cannot be stored or read without it.',
    );
  }
  return createHash('sha256').update(raw, 'utf8').digest();
}

export function sealCredential(config: Config, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', loadKey(config), iv);
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
}

export function openCredential(config: Config, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + 16);
  const decipher = createDecipheriv('aes-256-gcm', loadKey(config), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + 16)), decipher.final()]).toString(
    'utf8',
  );
}
