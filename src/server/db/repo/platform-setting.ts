import { and, eq, isNotNull } from 'drizzle-orm';

import type { Executor } from '../client';
import { WATCHDOG_INTERVAL_DEFAULT_SEC } from '../../config';
import { platformSetting } from '../schema';

/** Queries against `platform_setting`, the single row of platform-wide settings. */

export async function readWatchdogIntervalSec(exec: Executor): Promise<number | undefined> {
  const [row] = await exec
    .select({ sec: platformSetting.watchdogIntervalSec })
    .from(platformSetting)
    .where(eq(platformSetting.id, 1));
  return row?.sec;
}

export async function saveWatchdogIntervalSec(
  exec: Executor,
  sec: number,
  updatedBy: string,
  now: Date,
): Promise<void> {
  await exec
    .insert(platformSetting)
    .values({ id: 1, watchdogIntervalSec: sec, updatedBy, updatedAt: now })
    .onConflictDoUpdate({
      target: platformSetting.id,
      set: { watchdogIntervalSec: sec, updatedBy, updatedAt: now },
    });
}

/**
 * Asks the Watchdog to run a check now. Creates the settings row when none
 * exists yet and never touches a saved interval.
 */
export async function requestWatchdogCheck(exec: Executor, now: Date): Promise<void> {
  await exec
    .insert(platformSetting)
    .values({
      id: 1,
      watchdogIntervalSec: WATCHDOG_INTERVAL_DEFAULT_SEC,
      updatedAt: now,
      watchdogCheckRequestedAt: now,
    })
    .onConflictDoUpdate({
      target: platformSetting.id,
      set: { watchdogCheckRequestedAt: now },
    });
}

/** Clears a pending check request. True when there was one: the caller owes a pass. */
export async function claimWatchdogCheckRequest(exec: Executor): Promise<boolean> {
  const claimed = await exec
    .update(platformSetting)
    .set({ watchdogCheckRequestedAt: null })
    .where(and(eq(platformSetting.id, 1), isNotNull(platformSetting.watchdogCheckRequestedAt)))
    .returning({ id: platformSetting.id });
  return claimed.length > 0;
}
