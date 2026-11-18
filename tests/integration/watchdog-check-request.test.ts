import { beforeEach, describe, expect, it } from 'vitest';

import { requestCheckAndWait } from '@/server/console/watchdog-check';
import { WATCHDOG_CHECK_MIN_GAP_SEC } from '@/server/config';
import {
  claimWatchdogCheckRequest,
  readWatchdogIntervalSec,
  requestWatchdogCheck,
  saveWatchdogIntervalSec,
} from '@/server/db/repo/platform-setting';
import { readBeat, recordBeat, WATCHDOG_PROCESS } from '@/server/db/repo/watchdog';
import { platformSetting } from '@/server/db/schema';

import { createHarness, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: the refresh button's link to the Watchdog: a request is stored on
 *     the one settings row, claimed exactly once, never overwrites a saved
 *     interval, and the web side reports the Watchdog answered only when the
 *     Watchdog itself wrote a new beat
 *   fails_when: a request is claimed twice or lost, a request resets the saved
 *     interval, a missing answer is reported as an answer, or a click within the
 *     minimum gap writes a request anyway
 *   no_claim: does not run the Watchdog's loop (tests/unit/watchdog-loop.test.ts
 *     covers it); the Watchdog here is a stand-in that polls and beats
 */

const now = new Date('2026-07-15T16:00:00.000Z');
/** Three polls and no real waiting: the "sleep" between polls is whatever the test wants to happen meanwhile. */
const polls = (sleep: () => Promise<void>) => ({ waitMs: 60, pollMs: 20, sleep });

let harness: Harness;

beforeEach(async () => {
  harness = createHarness(now);
  await truncateAll(harness.db);
});

async function requestedAt(): Promise<Date | null | undefined> {
  const [row] = await harness.db.select().from(platformSetting);
  return row?.watchdogCheckRequestedAt;
}

describe('check requests on platform_setting', () => {
  it('creates the row with the default interval when none exists', async () => {
    await requestWatchdogCheck(harness.db, now);

    expect(await readWatchdogIntervalSec(harness.db)).toBe(60);
    expect(await requestedAt()).toEqual(now);
  });

  it('leaves a saved interval alone', async () => {
    await saveWatchdogIntervalSec(harness.db, 30, 'ops@example.com', now);
    await requestWatchdogCheck(harness.db, now);

    expect(await readWatchdogIntervalSec(harness.db)).toBe(30);
    expect(await requestedAt()).toEqual(now);
  });

  it('is claimed once, then not again', async () => {
    await requestWatchdogCheck(harness.db, now);

    expect(await claimWatchdogCheckRequest(harness.db)).toBe(true);
    expect(await claimWatchdogCheckRequest(harness.db)).toBe(false);
    expect(await requestedAt()).toBeNull();
  });

  it('is not claimable when the table is empty', async () => {
    expect(await claimWatchdogCheckRequest(harness.db)).toBe(false);
  });
});

describe('requestCheckAndWait', () => {
  it('reports an answer when the Watchdog claims the request and writes a new beat', async () => {
    const old = new Date(now.getTime() - 40_000);
    await recordBeat(harness.db, WATCHDOG_PROCESS, old);

    // The Watchdog stand-in wakes between two polls, claims, and beats.
    let polled = 0;
    const answered = await requestCheckAndWait(
      harness.db,
      now,
      polls(async () => {
        polled += 1;
        if (polled === 2 && (await claimWatchdogCheckRequest(harness.db))) {
          await recordBeat(harness.db, WATCHDOG_PROCESS, now);
        }
      }),
    );

    expect(answered).toBe(true);
    expect(await readBeat(harness.db, WATCHDOG_PROCESS)).toEqual(now);
  });

  it('reports no answer when nobody answers, and leaves the request pending', async () => {
    const old = new Date(now.getTime() - 40_000);
    await recordBeat(harness.db, WATCHDOG_PROCESS, old);

    const answered = await requestCheckAndWait(harness.db, now, polls(() => Promise.resolve()));

    expect(answered).toBe(false);
    expect(await requestedAt()).toEqual(now);
  });

  it('answers at once and writes nothing when the Watchdog checked a moment ago', async () => {
    const justNow = new Date(now.getTime() - (WATCHDOG_CHECK_MIN_GAP_SEC * 1000 - 1));
    await recordBeat(harness.db, WATCHDOG_PROCESS, justNow);

    const answered = await requestCheckAndWait(harness.db, now, polls(() => Promise.resolve()));

    expect(answered).toBe(true);
    expect(await harness.db.select().from(platformSetting)).toEqual([]);
  });
});
