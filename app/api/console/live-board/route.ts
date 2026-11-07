import { resolveBoardAccess, sessionTokenFromCookieHeader } from '@/server/console/access';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import { readLiveBoard } from '@/server/db/repo/live-board';
import { systemClock } from '@/server/clock';

/**
 * The Live Board's data (`SPEC.md` Reliability 7), served only to Monitors and
 * Admins of the Company it shows. The Traveller's location and the number that
 * reaches them ride in every row, which is why this route existed nowhere
 * before the role gate did.
 */

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const { db } = getDb(getConfig().databaseUrl);
  const now = systemClock.now();

  const token = sessionTokenFromCookieHeader(request.headers.get('cookie'));
  const access = await resolveBoardAccess(db, token, now);

  if (!access.allowed) {
    // A real session the Console cannot serve is forbidden (403); no session
    // or a dead one is unauthenticated (401).
    const status = access.reason === 'no_session' || access.reason === 'expired' ? 401 : 403;
    return Response.json(
      { error: 'the Live Board is for Monitors and Admins', reason: access.reason },
      { status, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const board = await readLiveBoard(db, now, access.companyId);
  return Response.json(board, { headers: { 'Cache-Control': 'no-store' } });
}
