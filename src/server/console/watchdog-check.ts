import { MS_PER_SECOND } from '../clock';
import {
  WATCHDOG_CHECK_MIN_GAP_SEC,
  WATCHDOG_CHECK_POLL_MS,
  WATCHDOG_CHECK_WAIT_SEC,
} from '../config';
import type { Executor } from '../db/client';
import { requestWatchdogCheck } from '../db/repo/platform-setting';
import { readBeat, WATCHDOG_PROCESS } from '../db/repo/watchdog';

export interface WatchdogCheckOptions {
  readonly waitMs: number;
  readonly pollMs: number;
  readonly sleep: (ms: number) => Promise<void>;
}

const DEFAULT_OPTIONS: WatchdogCheckOptions = {
  waitMs: WATCHDOG_CHECK_WAIT_SEC * MS_PER_SECOND,
  pollMs: WATCHDOG_CHECK_POLL_MS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Asks the separate Watchdog process to run a check now and waits for its
 * answer. True when the Watchdog checked: it just did, or it wrote a new beat
 * inside the window. False when it did not answer in time.
 *
 * Only the Watchdog writes its own beat, so a true answer is never faked. The
 * answer is a beat that differs from the one seen before the request, so the
 * web and Watchdog clocks are never compared.
 */
export async function requestCheckAndWait(
  db: Executor,
  now: Date,
  options: WatchdogCheckOptions = DEFAULT_OPTIONS,
): Promise<boolean> {
  const before = await readBeat(db, WATCHDOG_PROCESS);
  if (before !== null && now.getTime() - before.getTime() < WATCHDOG_CHECK_MIN_GAP_SEC * MS_PER_SECOND) {
    return true;
  }

  await requestWatchdogCheck(db, now);

  for (let waited = 0; waited < options.waitMs; waited += options.pollMs) {
    await options.sleep(options.pollMs);
    const beat = await readBeat(db, WATCHDOG_PROCESS);
    if (beat !== null && (before === null || beat.getTime() !== before.getTime())) return true;
  }
  return false;
}
