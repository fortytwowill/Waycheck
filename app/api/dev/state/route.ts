import { devRouteDenial } from '@/dev/guard';
import { collectConsoleState } from '@/dev/queries';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';

/**
 * The dev console's data as JSON: the same Messages, Journeys and Jobs the `/dev`
 * page shows, for reading from a terminal with curl while a Journey runs.
 *
 * 404 unless assertDevTools() passes (docs/DEVTOOLS.md).
 */

// The console reads live rows. Static optimisation would freeze the answer at
// build time, when no database exists.
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const denial = devRouteDenial(request);
  if (denial) {
    return denial;
  }

  const { db } = getDb(getConfig().databaseUrl);
  return Response.json(await collectConsoleState(db));
}
