/**
 * The Live Board's rules, apart from the query that feeds it and the page that
 * draws it (`SPEC.md` Reliability 7, `GLOSSARY.md` "Live Board").
 *
 * The board is the only place a Monitor or Admin can see what Waycheck is
 * doing, so its most important rule is the one about not being trusted: data
 * that may be stale must say so rather than showing a reassuring list of
 * Journeys that was true a minute ago.
 *
 * `BOARD_REFRESH_SEC` and `BOARD_STALE_AFTER_SEC` are product rules, so they
 * live with the others in `src/server/config.ts`.
 */

import { BOARD_STALE_AFTER_SEC, WATCHDOG_LATE_GRACE_SEC } from '../config';

/**
 * What the board says when it cannot vouch for what it is showing. Fixed by
 * `SPEC.md` Reliability 7 and reproduced to the character.
 */
export const BOARD_STALE_MESSAGE = 'Data is stale, call your Travellers directly';

/** Shown, with a sign-in link, when the board's session has ended. */
export const BOARD_SIGNED_OUT_MESSAGE = 'Signed out';

/** Shown when a refresh asked the Watchdog to check and it did not answer in time. */
export const WATCHDOG_NO_ANSWER_MESSAGE =
  'The Watchdog has not answered the check request yet. Its countdown shows when it last checked.';

/**
 * Seconds left until the Watchdog's next check, from the server's number at the
 * moment it arrived and the time elapsed since. Recomputed from elapsed time,
 * never decremented, so a throttled background tab does not freeze the number.
 */
export function watchdogRemaining(serverSec: number, elapsedMs: number): number {
  return Math.round(serverSec - elapsedMs / 1000);
}

/**
 * Whether the board must show itself as stale.
 *
 * A failed refresh counts as stale however recent the last success was, because
 * the failure is the thing the viewer needs to know about. An age that cannot
 * be determined is stale too: unknown is not fresh.
 */
export function isBoardStale(input: {
  readonly lastRefreshAgeSec: number | null;
  readonly lastRefreshFailed: boolean;
}): boolean {
  if (input.lastRefreshFailed || input.lastRefreshAgeSec === null) {
    return true;
  }
  return input.lastRefreshAgeSec > BOARD_STALE_AFTER_SEC;
}

/**
 * The health banner's verdict on the worker, from the heartbeat age the board
 * was given. Separate from the Watchdog's own verdict on purpose: this one only
 * decides what a person is shown, and the Watchdog decides what is done.
 */
export type BoardHealth = 'healthy' | 'degraded' | 'unknown';

export function boardHealth(input: {
  readonly heartbeatAgeSec: number | null;
  readonly staleAfterSec: number;
  readonly outageOpen: boolean;
}): BoardHealth {
  if (input.outageOpen) {
    return 'degraded';
  }
  if (input.heartbeatAgeSec === null) {
    // The worker has never written a beat. Nothing is firing, and saying
    // "healthy" would be the dangerous answer.
    return 'unknown';
  }
  return input.heartbeatAgeSec <= input.staleAfterSec ? 'healthy' : 'degraded';
}

export type BoardStatus = 'ok' | 'warning' | 'critical';

/**
 * What the health banner's icon says: how worried a Monitor should be.
 *
 * `critical`: the board cannot vouch for what it shows (the last refresh
 * failed), the Watchdog has declared Degraded Mode (an outage is open), or the
 * Company's messaging check is failing, so no Journey can start. `warning`: no
 * outage is open yet, but the worker's beat is late or has never been seen, so
 * monitoring cannot be confirmed. `ok` is the only verdict that says Waycheck is
 * watching.
 */
export function boardStatus(input: {
  readonly heartbeatAgeSec: number | null;
  readonly staleAfterSec: number;
  readonly outageOpen: boolean;
  readonly lastRefreshFailed: boolean;
  readonly messagingDown: boolean;
}): BoardStatus {
  if (input.lastRefreshFailed || input.outageOpen || input.messagingDown) {
    return 'critical';
  }
  return boardHealth(input) === 'healthy' ? 'ok' : 'warning';
}

export interface WatchdogCountdown {
  readonly text: string;
  /** True when the Watchdog has not run, or a check is well past due: shown in red. */
  readonly late: boolean;
}

/**
 * What the board says about the Watchdog's next check. `secondsToCheck` is
 * the time left until the next check is due, negative once it is overdue, or
 * null when the Watchdog has never recorded one. A check up to
 * `WATCHDOG_LATE_GRACE_SEC` past due is only "checking now"; beyond that it is late.
 */
export function watchdogCountdown(
  secondsToCheck: number | null,
  intervalSec: number,
): WatchdogCountdown {
  const every = ` · every ${String(intervalSec)}s`;
  if (secondsToCheck === null) {
    return { text: `Watchdog has not run yet${every}`, late: true };
  }
  if (secondsToCheck > 0) {
    return { text: `Watchdog check in ${String(secondsToCheck)}s${every}`, late: false };
  }
  if (secondsToCheck >= -WATCHDOG_LATE_GRACE_SEC) {
    return { text: `Watchdog checking now${every}`, late: false };
  }
  return { text: `Watchdog check is late${every}`, late: true };
}
