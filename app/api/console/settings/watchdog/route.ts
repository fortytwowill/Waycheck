import { z } from 'zod';

import { systemClock } from '@/server/clock';
import {
  WATCHDOG_INTERVAL_MAX_SEC,
  WATCHDOG_INTERVAL_MIN_SEC,
} from '@/server/config';
import { isPlatformOperator } from '@/server/console/access';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { webContext } from '@/server/web-context';
import { requestWatchdogCheck, saveWatchdogIntervalSec } from '@/server/db/repo/platform-setting';

/**
 * How often the Watchdog checks. One value for every Company, so only the
 * platform operator (`OPERATOR_EMAIL`) may change it.
 */

export const dynamic = 'force-dynamic';

const WatchdogBody = z.object({
  intervalSec: z.number().int().min(WATCHDOG_INTERVAL_MIN_SEC).max(WATCHDOG_INTERVAL_MAX_SEC),
});

export async function PUT(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;

  if (!(await isPlatformOperator(db, access.userId, config.operatorEmail))) {
    return noStoreJson({ error: 'Only the platform operator can change the Watchdog interval.' }, 403);
  }
  const body = await readJson(request, WatchdogBody);
  if (body instanceof Response) return body;

  await saveWatchdogIntervalSec(db, body.intervalSec, access.userId, systemClock.now());
  // Wake the Watchdog so the new interval applies within seconds, not after the old wait.
  await requestWatchdogCheck(db, systemClock.now());
  return noStoreJson({ intervalSec: body.intervalSec });
}
