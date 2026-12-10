import { describe, expect, it } from 'vitest';

import { BOARD_REFRESH_SEC, BOARD_STALE_AFTER_SEC, WATCHDOG_LATE_GRACE_SEC } from '@/server/config';
import {
  BOARD_STALE_MESSAGE,
  boardHealth,
  boardStatus,
  isBoardStale,
  watchdogCountdown,
  watchdogRemaining,
} from '@/server/domain/live-board';

/**
 * Card: `SPEC.md` Reliability 7. The Live Board's most important rule is the one
 * about not being trusted: data that may be stale says so, rather than showing
 * a reassuring list of Journeys that was true a minute ago.
 *
 * Every "unknown" case is asserted to be stale or degraded, never healthy. A
 * board that claims to be live when it is not is worse than no board.
 */

describe('isBoardStale', () => {
  it('is fresh just inside the window', () => {
    expect(isBoardStale({ lastRefreshAgeSec: BOARD_STALE_AFTER_SEC, lastRefreshFailed: false })).toBe(
      false,
    );
  });

  it('is stale one second past the window', () => {
    expect(
      isBoardStale({ lastRefreshAgeSec: BOARD_STALE_AFTER_SEC + 1, lastRefreshFailed: false }),
    ).toBe(true);
  });

  it('is stale after a failed refresh however recent the last success was', () => {
    expect(isBoardStale({ lastRefreshAgeSec: 0, lastRefreshFailed: true })).toBe(true);
  });

  it('treats an unknown age as stale, because unknown is not fresh', () => {
    expect(isBoardStale({ lastRefreshAgeSec: null, lastRefreshFailed: false })).toBe(true);
  });

  it('allows four refreshes to be missed before going grey', () => {
    // A single slow response is not a reason to tell a Monitor to start ringing.
    expect(BOARD_STALE_AFTER_SEC / BOARD_REFRESH_SEC).toBe(4);
  });

  it('uses the wording SPEC.md fixes', () => {
    expect(BOARD_STALE_MESSAGE).toBe('Data is stale, call your Travellers directly');
  });
});

describe('watchdogRemaining', () => {
  it('starts at the server number', () => {
    expect(watchdogRemaining(60, 0)).toBe(60);
  });

  it('follows elapsed time, so a throttled tab does not freeze the number', () => {
    expect(watchdogRemaining(60, 90_000)).toBe(-30);
  });

  it('rounds to the nearest second', () => {
    expect(watchdogRemaining(5, 1_400)).toBe(4);
  });
});

describe('boardHealth', () => {
  const staleAfterSec = 90;

  it('is healthy with a fresh beat and no outage', () => {
    expect(boardHealth({ heartbeatAgeSec: 10, staleAfterSec, outageOpen: false })).toBe('healthy');
  });

  it('is degraded while an outage is open, however fresh the beat', () => {
    expect(boardHealth({ heartbeatAgeSec: 1, staleAfterSec, outageOpen: true })).toBe('degraded');
  });

  it('is degraded on a stale beat', () => {
    expect(boardHealth({ heartbeatAgeSec: staleAfterSec + 1, staleAfterSec, outageOpen: false })).toBe(
      'degraded',
    );
  });

  it('holds a beat exactly at the threshold healthy', () => {
    expect(boardHealth({ heartbeatAgeSec: staleAfterSec, staleAfterSec, outageOpen: false })).toBe(
      'healthy',
    );
  });

  it('is unknown, never healthy, when the worker has never beaten', () => {
    expect(boardHealth({ heartbeatAgeSec: null, staleAfterSec, outageOpen: false })).toBe('unknown');
  });
});

// protects: the banner icon says Waycheck is watching only when it is
// fails_when: a late or never-seen beat reads ok, or an open outage or a failed refresh reads anything but critical
// no_claim: does not prove the icon is drawn; this is the verdict, not the pixels
describe('boardStatus', () => {
  const staleAfterSec = 90;
  const base = {
    heartbeatAgeSec: 10,
    staleAfterSec,
    outageOpen: false,
    lastRefreshFailed: false,
    messagingDown: false,
  };

  it('is ok with a fresh beat, no outage and a good refresh', () => {
    expect(boardStatus(base)).toBe('ok');
  });

  it('holds a beat exactly at the threshold ok', () => {
    expect(boardStatus({ ...base, heartbeatAgeSec: staleAfterSec })).toBe('ok');
  });

  it('is critical while an outage is open, however fresh the beat', () => {
    expect(boardStatus({ ...base, heartbeatAgeSec: 1, outageOpen: true })).toBe('critical');
  });

  it('is critical after a failed refresh, however healthy the last board was', () => {
    expect(boardStatus({ ...base, lastRefreshFailed: true })).toBe('critical');
  });

  it('is critical while messaging is down, however fresh the beat', () => {
    expect(boardStatus({ ...base, messagingDown: true })).toBe('critical');
  });

  it('is only a warning on a late beat before the Watchdog declares an outage', () => {
    expect(boardStatus({ ...base, heartbeatAgeSec: staleAfterSec + 1 })).toBe('warning');
  });

  it('is a warning, never ok, when the worker has never beaten', () => {
    expect(boardStatus({ ...base, heartbeatAgeSec: null })).toBe('warning');
  });
});

// protects: the board tells a Monitor when the Watchdog's next check is due, and shows red only when the Watchdog never ran or is well past due
// fails_when: a check exactly on the grace limit reads late, one second past it reads "checking now", a Watchdog that never ran reads as fine, or the Settings interval is missing from the text
// no_claim: does not prove the text is drawn or that the page counts down; this is the wording and the late verdict
describe('watchdogCountdown', () => {
  const interval = 60;

  it.each([
    ['counts down to a check still ahead', 42, 'Watchdog check in 42s · every 60s', false],
    ['says checking now when the check is due this second', 0, 'Watchdog checking now · every 60s', false],
    [
      'still says checking now exactly on the grace limit',
      -WATCHDOG_LATE_GRACE_SEC,
      'Watchdog checking now · every 60s',
      false,
    ],
    [
      'says late one second past the grace limit',
      -WATCHDOG_LATE_GRACE_SEC - 1,
      'Watchdog check is late · every 60s',
      true,
    ],
    ['says it has not run when it never recorded a check', null, 'Watchdog has not run yet · every 60s', true],
  ] as const)('%s', (_name, secondsToCheck, text, late) => {
    expect(watchdogCountdown(secondsToCheck, interval)).toEqual({ text, late });
  });

  it('names the interval it was given, not a fixed one', () => {
    expect(watchdogCountdown(5, 30).text).toBe('Watchdog check in 5s · every 30s');
  });
});
