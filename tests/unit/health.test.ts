import { describe, expect, it } from 'vitest';

import { assessHealth, formatReasons, type HealthInput } from '@/server/domain/health';

/**
 * Card: the Watchdog's verdict (`SPEC.md` Reliability 3,
 * `docs/adr/0006-independent-watchdog-and-fail-closed.md`).
 *
 * The three checks are the whole of the decision, so each one gets a healthy
 * case and an unhealthy case. A false unhealthy verdict is not a harmless bug:
 * it texts every Traveller that nobody is watching them.
 */

const NOW = new Date('2026-11-06T17:00:00.000Z');
const STALE_AFTER_SEC = 90;

function input(overrides: Partial<HealthInput> = {}): HealthInput {
  return {
    databaseUp: true,
    workerBeatAt: new Date(NOW.getTime() - 10_000),
    overdueJobs: 0,
    now: NOW,
    staleAfterSec: STALE_AFTER_SEC,
    ...overrides,
  };
}

describe('assessHealth', () => {
  it('reports healthy when the beat is fresh, no job is overdue and the database answers', () => {
    const verdict = assessHealth(input());

    expect(verdict.healthy).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.beatAgeMs).toBe(10_000);
  });

  it('reports only the database when it does not answer, because the other checks read from it', () => {
    const verdict = assessHealth(input({ databaseUp: false, overdueJobs: 4 }));

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['database_unreachable']);
    expect(verdict.beatAgeMs).toBeNull();
  });

  it('reports a missing heartbeat when the worker has never written one', () => {
    const verdict = assessHealth(input({ workerBeatAt: null }));

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['worker_heartbeat_missing']);
    expect(verdict.beatAgeMs).toBeNull();
  });

  it('holds a beat exactly at the threshold to be fresh', () => {
    const verdict = assessHealth({
      ...input(),
      workerBeatAt: new Date(NOW.getTime() - STALE_AFTER_SEC * 1000),
    });

    expect(verdict.healthy).toBe(true);
  });

  it('calls a beat one millisecond past the threshold stale', () => {
    const verdict = assessHealth({
      ...input(),
      workerBeatAt: new Date(NOW.getTime() - STALE_AFTER_SEC * 1000 - 1),
    });

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['worker_heartbeat_stale']);
  });

  it('treats a beat timestamped in the future as fresh rather than as clock skew to alert on', () => {
    const verdict = assessHealth({
      ...input(),
      workerBeatAt: new Date(NOW.getTime() + 5_000),
    });

    expect(verdict.healthy).toBe(true);
    expect(verdict.beatAgeMs).toBe(0);
  });

  it('reports overdue jobs even while the worker is beating, because a live worker can still stall', () => {
    const verdict = assessHealth(input({ overdueJobs: 1 }));

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['jobs_overdue']);
  });

  it('reports both the stale beat and the overdue jobs when both are true', () => {
    const verdict = assessHealth(
      input({ workerBeatAt: new Date(NOW.getTime() - 600_000), overdueJobs: 3 }),
    );

    expect(verdict.reasons).toEqual(['worker_heartbeat_stale', 'jobs_overdue']);
  });
});

describe('formatReasons', () => {
  it('joins the reasons for the outage row', () => {
    expect(formatReasons(['worker_heartbeat_stale', 'jobs_overdue'])).toBe(
      'worker_heartbeat_stale,jobs_overdue',
    );
  });

  it('is empty for a healthy verdict', () => {
    expect(formatReasons([])).toBe('');
  });
});
