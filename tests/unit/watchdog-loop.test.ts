import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '@/server/log';
import { startWatchdogLoop } from '@/server/watchdog/loop';

/**
 * card:
 *   protects: the Watchdog's schedule: it waits the interval the operator last
 *     saved, answers a check request within seconds, never runs two passes at
 *     once, and keeps ticking when the database cannot be read
 *   fails_when: a database outage stops the Watchdog, a saved interval is
 *     ignored until a restart, a refresh request waits out the whole interval,
 *     a request is lost or answered twice, or two cycles overlap
 *   no_claim: runs no real timer and no real cycle; the cycle itself is covered elsewhere
 */

function fakeLog(): Logger {
  const log: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  };
  return log;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A clock and one-timer schedule the test advances by hand. */
function fakeTime() {
  let now = 0;
  let pending: { callback: () => void; at: number } | undefined;
  const clock = {
    nowMs: () => now,
    schedule: (callback: () => void, delayMs: number) => {
      pending = { callback, at: now + delayMs };
      return () => {
        pending = undefined;
      };
    },
    hasPending: () => pending !== undefined,
    /** Fires every timer that falls due within `ms`, in order. */
    async runFor(ms: number) {
      const end = now + ms;
      await settle();
      while (pending && pending.at <= end) {
        const { callback, at } = pending;
        pending = undefined;
        now = at;
        callback();
        await settle();
      }
      now = end;
    },
  };
  return clock;
}

function start(overrides: Partial<Parameters<typeof startWatchdogLoop>[0]> = {}) {
  const time = fakeTime();
  const log = fakeLog();
  const runCycle = overrides.runCycle ?? vi.fn(() => Promise.resolve());
  const loop = startWatchdogLoop({
    runCycle,
    readIntervalSec: () => Promise.resolve(undefined),
    claimCheckRequest: () => Promise.resolve(false),
    log,
    schedule: time.schedule,
    nowMs: time.nowMs,
    ...overrides,
  });
  return { time, log, runCycle: runCycle as ReturnType<typeof vi.fn>, loop };
}

describe('startWatchdogLoop', () => {
  it('waits out the stored interval, polling on the way', async () => {
    const { time, runCycle } = start();
    await time.runFor(59_999);
    expect(runCycle).toHaveBeenCalledTimes(1);
    await time.runFor(1);
    expect(runCycle).toHaveBeenCalledTimes(2);
  });

  it('keeps watching at the last interval when the setting cannot be read', async () => {
    const { time, runCycle, log } = start({
      readIntervalSec: () => Promise.reject(new Error('database is down')),
    });
    await time.runFor(60_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalled();
  });

  it('uses a newly saved interval for the next wait', async () => {
    let saved: number | undefined = undefined;
    const { time, runCycle } = start({ readIntervalSec: () => Promise.resolve(saved) });
    await settle();
    saved = 30;
    await time.runFor(60_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    await time.runFor(29_999);
    expect(runCycle).toHaveBeenCalledTimes(2);
    await time.runFor(1);
    expect(runCycle).toHaveBeenCalledTimes(3);
  });

  it('falls back to the default and warns when the stored value is out of bounds', async () => {
    const { time, runCycle, log } = start({ readIntervalSec: () => Promise.resolve(5) });
    await time.runFor(59_999);
    expect(runCycle).toHaveBeenCalledTimes(1);
    await time.runFor(1);
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalled();
  });

  it('runs a pass before the interval is up when a check was requested', async () => {
    let requested = false;
    const { time, runCycle } = start({
      claimCheckRequest: () => {
        const was = requested;
        requested = false;
        return Promise.resolve(was);
      },
    });
    await time.runFor(10_000);
    expect(runCycle).toHaveBeenCalledTimes(1);

    requested = true;
    await time.runFor(2_000);
    expect(runCycle).toHaveBeenCalledTimes(2);

    // The request is spent: no third pass until the interval is up again.
    await time.runFor(57_999);
    expect(runCycle).toHaveBeenCalledTimes(2);
  });

  it('applies an interval saved together with a request at once', async () => {
    let saved: number | undefined = undefined;
    let requested = false;
    const { time, runCycle } = start({
      readIntervalSec: () => Promise.resolve(saved),
      claimCheckRequest: () => {
        const was = requested;
        requested = false;
        return Promise.resolve(was);
      },
    });
    await time.runFor(10_000);
    saved = 15;
    requested = true;
    await time.runFor(2_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    await time.runFor(14_999);
    expect(runCycle).toHaveBeenCalledTimes(2);
    await time.runFor(1);
    expect(runCycle).toHaveBeenCalledTimes(3);
  });

  it('answers a request made during a pass with one follow-up pass, never two at once', async () => {
    let requested = false;
    let active = 0;
    let maxActive = 0;
    const finishers: (() => void)[] = [];
    const { time, runCycle } = start({
      runCycle: vi.fn(() => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<void>((resolve) => {
          finishers.push(() => {
            active -= 1;
            resolve();
          });
        });
      }),
      claimCheckRequest: () => {
        const was = requested;
        requested = false;
        return Promise.resolve(was);
      },
    });
    await settle();
    // The first pass is still running: no timer is armed, so nothing can overlap it.
    expect(time.hasPending()).toBe(false);
    requested = true;
    finishers[0]?.();
    await settle();

    await time.runFor(2_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(active).toBe(1);
    finishers[1]?.();
    await settle();

    await time.runFor(50_000);
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
  });

  it('keeps the schedule and warns once while check requests cannot be read', async () => {
    let failing = true;
    const { time, runCycle, log } = start({
      claimCheckRequest: () =>
        failing ? Promise.reject(new Error('database is down')) : Promise.resolve(false),
    });
    await time.runFor(60_000);
    // The due pass still ran although every claim failed.
    expect(runCycle).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);

    failing = false;
    await time.runFor(4_000);
    expect(log.info).toHaveBeenCalledWith('watchdog: check requests are readable again');
  });

  it('does not run another pass once stopped', async () => {
    const { time, runCycle, loop } = start();
    await settle();
    loop.stop();
    expect(time.hasPending()).toBe(false);
    await time.runFor(120_000);
    expect(runCycle).toHaveBeenCalledTimes(1);
  });
});
