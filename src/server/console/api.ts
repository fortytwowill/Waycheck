import { z } from 'zod';

import { getConfig } from '../config';
import type { Executor } from '../db/client';
import { noStoreJson } from '../web-response';
import {
  isAdmin,
  needsSignIn,
  resolveBoardAccess,
  sessionTokenFromCookieHeader,
  type BoardAccess,
} from './access';

/**
 * What every Console API handler shares: the role gate and JSON body parsing.
 *
 * The session cookie is `SameSite=Lax`, which stops a page on another *site*
 * but not one on a sibling origin of the same site (another port, or another
 * subdomain). So a request that changes something must also prove where it came
 * from, before the cookie is trusted.
 */

export type ConsoleAllowed = Extract<BoardAccess, { allowed: true }>;

export interface GateOptions {
  /** The route's own sentence for who the route is for. */
  readonly refusal: string;
  /** Configuration (Settings, Travellers, the contact lists) is Admin-only. */
  readonly adminOnly?: boolean;
}

/** The gate for every Settings handler. */
export const ADMIN_ONLY: GateOptions = { refusal: 'Only Admins can do this', adminOnly: true };

/**
 * The caller's access, or the response that refuses them. A real session the
 * Console cannot serve is forbidden (403); no session or a dead one is
 * unauthenticated (401).
 */
export async function consoleGate(
  request: Request,
  exec: Executor,
  now: Date,
  { refusal, adminOnly = false }: GateOptions,
): Promise<ConsoleAllowed | Response> {
  if (!originAllowed(request, getConfig().publicBaseUrl)) {
    return noStoreJson({ error: 'This request did not come from the Console', reason: 'cross_origin' }, 403);
  }
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  const access = await resolveBoardAccess(exec, token, now);
  const refused: BoardAccess =
    access.allowed && adminOnly && !isAdmin(access.role)
      ? { allowed: false, reason: 'forbidden' }
      : access;

  if (refused.allowed) return refused;
  return noStoreJson({ error: refusal, reason: refused.reason }, needsSignIn(refused) ? 401 : 403);
}

/**
 * The parsed body, or the refusal to send back. The body must be declared
 * `application/json`: a page on another origin can send `text/plain` without a
 * preflight, but cannot send JSON without one.
 */
export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return noStoreJson({ error: 'the request body must be application/json' }, 415);
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return noStoreJson({ error: 'the request body is not JSON' }, 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message ?? 'invalid request' }, 400);
  }
  return parsed.data;
}

const SAFE_METHODS: Readonly<Record<string, true>> = { GET: true, HEAD: true, OPTIONS: true };

/**
 * The origin a header claims. An `Origin` header is already an origin, so it
 * must equal its own parsed form: `http://user@host`, a trailing path or a
 * list of several origins are refused, not normalised into a match. A `Referer`
 * is a whole URL, so only its origin is taken.
 */
function originOf(value: string | null, isOriginHeader = false): string | null {
  if (!value) return null;
  try {
    const origin = new URL(value).origin;
    return isOriginHeader && origin !== value ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Whether a request may change state: a safe method always may; any other must
 * come from this app's own origin, as the browser's `Origin` header says (the
 * `Referer` is read only when `Origin` is absent). A missing, malformed or
 * `null` origin is refused. Behind a proxy `request.url` is the internal
 * address, so `PUBLIC_BASE_URL` counts as this app's origin too.
 */
export function originAllowed(request: Request, publicBaseUrl: string | undefined): boolean {
  if (SAFE_METHODS[request.method] === true) return true;
  const claimed = request.headers.has('origin')
    ? originOf(request.headers.get('origin'), true)
    : originOf(request.headers.get('referer'));
  if (claimed === null) return false;
  return claimed === new URL(request.url).origin || claimed === originOf(publicBaseUrl ?? null);
}
