import {
  WATCHDOG_INTERVAL_DEFAULT_SEC,
  WATCHDOG_INTERVAL_MAX_SEC,
  WATCHDOG_INTERVAL_MIN_SEC,
  WATCHDOG_WAKE_POLL_SEC,
} from '../config';
import type { Logger } from '../log';
import { MS_PER_SECOND } from '../clock';

/**
 * The Watchdog's schedule. Each pass runs one cycle, re-reads the interval the
 * operator may have changed, then waits until the next pass is due. The wait is
 * a chain of short ticks, not one long timer, so a check request (a Monitor
 * pressing refresh, or the operator saving a new interval) is noticed within
 * `WATCHDOG_WAKE_POLL_SEC` and runs a pass at once.
 *
 * Invariants:
 * - One pass at a time: a tick is armed only after the previous pass or tick
 *   finished.
 * - A request made during a pass is claimed at the first tick after it and gets
 *   exactly one follow-up pass.
 * - A failed claim never skips a due pass, and never stops the schedule: the
 *   Watchdog must keep ticking while the database is down, because that is
 *   exactly when somebody needs it.
 * - The interval is re-read after every pass, so a request made together with a
 *   saved interval applies at once. A failed read keeps the last interval.
 */

export interface WatchdogLoopDeps {
  readonly runCycle: () => Promise<void>;
  readonly readIntervalSec: () => Promise<number | undefined>;
  /** Clears a pending check request. True when there was one. */
  readonly claimCheckRequest: () => Promise<boolean>;
  readonly log: Logger;
  /** Arms one timer and returns its canceller. */
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
  readonly nowMs: () => number;
}

export function startWatchdogLoop(deps: WatchdogLoopDeps): { stop: () => void } {
  const { runCycle, readIntervalSec, claimCheckRequest, log, schedule, nowMs } = deps;
  let intervalSec = WATCHDOG_INTERVAL_DEFAULT_SEC;
  let dueAtMs = 0;
  let claimFailing = false;
  let stopped = false;
  let cancel: () => void = () => {};

  const resolveInterval = async (): Promise<void> => {
    let stored: number | undefined;
    try {
      stored = await readIntervalSec();
    } catch (error: unknown) {
      log.error('watchdog: could not read the interval, keeping the last one', {
        error,
        intervalSec,
      });
      return;
    }

    let next = WATCHDOG_INTERVAL_DEFAULT_SEC;
    if (stored !== undefined) {
      if (stored >= WATCHDOG_INTERVAL_MIN_SEC && stored <= WATCHDOG_INTERVAL_MAX_SEC) {
        next = stored;
      } else {
        log.warn('watchdog: the stored interval is out of bounds, using the default', {
          stored,
          intervalSec: next,
        });
      }
    }
    if (next !== intervalSec) {
      intervalSec = next;
      log.info('watchdog interval changed', { intervalSec });
    }
  };

  const claim = async (): Promise<boolean> => {
    try {
      const requested = await claimCheckRequest();
      if (claimFailing) {
        claimFailing = false;
        log.info('watchdog: check requests are readable again');
      }
      return requested;
    } catch (error: unknown) {
      if (!claimFailing) {
        claimFailing = true;
        log.warn('watchdog: could not read check requests; the schedule keeps running', { error });
      }
      return false;
    }
  };

  const arm = (): void => {
    const untilDueMs = dueAtMs - nowMs();
    cancel = schedule(
      () => void wake(),
      Math.max(0, Math.min(WATCHDOG_WAKE_POLL_SEC * MS_PER_SECOND, untilDueMs)),
    );
  };

  const wake = async (): Promise<void> => {
    if (stopped) return;
    const requested = await claim();
    if (stopped) return;
    if (requested || nowMs() >= dueAtMs) await pass();
    else arm();
  };

  const pass = async (): Promise<void> => {
    if (stopped) return;
    try {
      await runCycle();
    } catch (error: unknown) {
      // A Watchdog that quits on one bad cycle leaves nobody watching.
      log.error('watchdog: the cycle failed', { error });
    }
    if (stopped) return;
    await resolveInterval();
    if (stopped) return;
    dueAtMs = nowMs() + intervalSec * MS_PER_SECOND;
    arm();
  };

  void pass();

  return {
    stop: () => {
      stopped = true;
      cancel();
    },
  };
}
