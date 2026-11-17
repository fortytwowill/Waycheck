import { MS_PER_SECOND } from '../clock';

/**
 * The Watchdog's verdict, as a pure function of what it measured.
 *
 * Kept apart from the process that measures it so the decision is testable
 * without a database, a timer or a dead worker: every branch here is one case
 * in tests/unit/health.test.ts.
 *
 * `SPEC.md` Reliability 3 fixes the three checks: the worker heartbeat is
 * fresh, no scheduled job is overdue beyond the grace period, and the database
 * answers.
 */

/**
 * Why Waycheck is unhealthy. Stored on the outage row and logged, so these
 * strings are a record a person reads later, not an internal enum.
 */
export type HealthReason =
  | 'database_unreachable'
  | 'worker_heartbeat_missing'
  | 'worker_heartbeat_stale'
  | 'jobs_overdue';

export interface HealthInput {
  /** Whether a trivial query reached Postgres on this cycle. */
  readonly databaseUp: boolean;
  /** The worker's last beat, or null when it has never written one. */
  readonly workerBeatAt: Date | null;
  /** Scheduled jobs past their start time by more than the grace period. */
  readonly overdueJobs: number;
  readonly now: Date;
  /** `config.heartbeatStaleSec`. */
  readonly staleAfterSec: number;
}

export interface HealthVerdict {
  readonly healthy: boolean;
  /** Empty when healthy. Ordered most fundamental first. */
  readonly reasons: readonly HealthReason[];
  /** Age of the worker's last beat in milliseconds, or null when it never beat. */
  readonly beatAgeMs: number | null;
}

/**
 * A beat timestamped in the future counts as fresh rather than stale. Postgres
 * and the process clock can disagree by a little, and a Watchdog that reads
 * clock skew as a dead worker would text every Traveller about nothing.
 */
function beatAge(now: Date, beatAt: Date): number {
  return Math.max(0, now.getTime() - beatAt.getTime());
}

export function assessHealth(input: HealthInput): HealthVerdict {
  const reasons: HealthReason[] = [];

  // A database that does not answer makes the other two checks unanswerable:
  // both read from it. Reported alone, so the log says what actually broke.
  if (!input.databaseUp) {
    return { healthy: false, reasons: ['database_unreachable'], beatAgeMs: null };
  }

  const beatAgeMs = input.workerBeatAt === null ? null : beatAge(input.now, input.workerBeatAt);

  if (beatAgeMs === null) {
    reasons.push('worker_heartbeat_missing');
  } else if (beatAgeMs > input.staleAfterSec * MS_PER_SECOND) {
    reasons.push('worker_heartbeat_stale');
  }

  if (input.overdueJobs > 0) {
    reasons.push('jobs_overdue');
  }

  return { healthy: reasons.length === 0, reasons, beatAgeMs };
}

/** The `reasons` column on an outage row, and the field in a log line. */
export function formatReasons(reasons: readonly HealthReason[]): string {
  return reasons.join(',');
}
