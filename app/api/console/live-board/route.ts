import { consoleGate } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { requestCheckAndWait } from '@/server/console/watchdog-check';
import { webContext } from '@/server/web-context';
import { readLiveBoard } from '@/server/db/repo/live-board';
import { systemClock } from '@/server/clock';

/**
 * The Live Board's data (`SPEC.md` Reliability 7), served only to Monitors,
 * Approvers and Admins of the Company it shows. The Traveller's location and the number that
 * reaches them ride in every row, which is why this route existed nowhere
 * before the role gate did.
 *
 * GET reads the board. POST is the refresh button: it also asks the Watchdog to
 * check now and waits for its answer, so the countdown restarts because a check
 * really happened. The request is platform-wide and harmless: Degraded Mode
 * texts dedupe per outage, so an extra cycle sends nothing new.
 */

export const dynamic = 'force-dynamic';

const BOARD_REFUSAL = 'the Live Board is for Monitors, Approvers and Admins';

export async function GET(request: Request): Promise<Response> {
  const { db } = webContext();
  const now = systemClock.now();

  const gate = await consoleGate(request, db, now, { refusal: BOARD_REFUSAL });
  if (gate instanceof Response) return gate;

  const board = await readLiveBoard(db, now, gate.companyId);
  return noStoreJson(board);
}

export async function POST(request: Request): Promise<Response> {
  const { db } = webContext();

  const gate = await consoleGate(request, db, systemClock.now(), { refusal: BOARD_REFUSAL });
  if (gate instanceof Response) return gate;

  const watchdogAnswered = await requestCheckAndWait(db, systemClock.now());
  const board = await readLiveBoard(db, systemClock.now(), gate.companyId);
  return noStoreJson({ ...board, watchdogAnswered });
}
