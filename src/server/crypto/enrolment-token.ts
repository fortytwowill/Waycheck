import { createHash, randomBytes } from 'node:crypto';

/**
 * An enrolment link carries a random token. Only its SHA-256 is stored, so a
 * database read does not give anyone a working link. The token is 256 random
 * bits, which is why the public form route needs no rate limit.
 */
export function hashEnrolmentToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function newEnrolmentToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashEnrolmentToken(token) };
}
