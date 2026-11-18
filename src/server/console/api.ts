import { z } from 'zod';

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
  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  const access = await resolveBoardAccess(exec, token, now);
  const refused: BoardAccess =
    access.allowed && adminOnly && !isAdmin(access.role)
      ? { allowed: false, reason: 'forbidden' }
      : access;

  if (refused.allowed) return refused;
  return noStoreJson({ error: refusal, reason: refused.reason }, needsSignIn(refused) ? 401 : 403);
}

/** The parsed body, or a 400 naming the first problem. */
export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T | Response> {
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
