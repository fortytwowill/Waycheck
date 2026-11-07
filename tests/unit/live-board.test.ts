import { describe, expect, it } from 'vitest';

import { BOARD_REFRESH_SEC, BOARD_STALE_AFTER_SEC } from '@/server/config';
import { BOARD_STALE_MESSAGE, boardHealth, isBoardStale } from '@/server/domain/live-board';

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
