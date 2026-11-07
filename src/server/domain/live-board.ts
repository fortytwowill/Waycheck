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

import { BOARD_STALE_AFTER_SEC } from '../config';

/**
 * What the board says when it cannot vouch for what it is showing. Fixed by
 * `SPEC.md` Reliability 7 and reproduced to the character.
 */
export const BOARD_STALE_MESSAGE = 'Data is stale, call your Travellers directly';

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
