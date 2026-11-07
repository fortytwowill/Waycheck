import { sql } from 'drizzle-orm';

import type { Database } from './db/client';
import { tzBaseline } from './db/schema';
import { runtimeTzdata, TZ_PROBE_INSTANT, zoneOffsetMinutes } from './domain/tz';
import type { Logger } from './log';

/**
 * The startup check that keeps two processes from disagreeing about when a
 * Check-in is due.
 *
 * The first process to start records what it computes for each Company's zone.
 * Every process after it compares and **refuses to start** on a mismatch, which
 * is the only version of this that fails closed: a warning would be read once
 * and then ignored, and the symptom it prevents is an alert an hour late.
 *
 * A deliberate runtime upgrade trips it on purpose. Clearing the baseline is
 * the documented way through, and `docs/TESTING.md` says to re-check the
 * timings when you do.
 */

export class TimeZoneDisagreementError extends Error {
  override readonly name = 'TimeZoneDisagreementError';
}

export interface TzGuardOptions {
  readonly db: Database;
  readonly log: Logger;
  /** `web`, `worker` or `watchdog`, recorded on a baseline this process writes. */
  readonly process: string;
}

/**
 * Checks every Company zone, recording a baseline for any that has none.
 *
 * A Company added later brings a zone nobody has recorded; the first process to
 * see it records it, which is the same race the first startup runs and is
 * settled the same way, by the primary key.
 */
export async function assertTimeZoneAgreement(options: TzGuardOptions): Promise<void> {
  const { db, log } = options;
  const tzdata = runtimeTzdata();

  const zones = await db.execute<{ zone: string }>(
    sql`select distinct time_zone as zone from company order by time_zone`,
  );

  if (zones.length === 0) {
    // No Company yet, so nothing to convert and nothing to disagree about.
    log.debug('time-zone check skipped: no Company is enrolled', { tzdata });
    return;
  }

  for (const { zone } of zones) {
    const offset = zoneOffsetMinutes(zone);

    const [recorded] = await db
      .insert(tzBaseline)
      .values({
        zone,
        probeOffsetMin: offset,
        tzdata,
        recordedBy: options.process,
        createdAt: TZ_PROBE_INSTANT,
        updatedAt: TZ_PROBE_INSTANT,
      })
      // Whoever got there first wins; `returning` is empty for the loser, which
      // is how this process learns to compare rather than to trust itself.
      .onConflictDoNothing()
      .returning();

    if (recorded) {
      log.info('time-zone baseline recorded', {
        zone,
        probeOffsetMin: offset,
        tzdata,
      });
      continue;
    }

    const [existing] = await db
      .select()
      .from(tzBaseline)
      .where(sql`${tzBaseline.zone} = ${zone}`);

    if (!existing) {
      throw new TimeZoneDisagreementError(
        `tz_baseline for ${zone} vanished between the insert and the read`,
      );
    }

    if (existing.probeOffsetMin !== offset) {
      throw new TimeZoneDisagreementError(
        `This process disagrees with the rest of Waycheck about ${zone}. ` +
          `At ${TZ_PROBE_INSTANT.toISOString()} it reads ${String(offset)} minutes from UTC; ` +
          `${existing.recordedBy} recorded ${String(existing.probeOffsetMin)} using tzdata ` +
          `${existing.tzdata}, and this runtime carries tzdata ${tzdata}. ` +
          'Two processes that disagree would schedule a Check-in an hour apart, so this one ' +
          'will not start. Deploy every process from one image, or clear tz_baseline and ' +
          're-check the timings (docs/TESTING.md).',
      );
    }

    log.debug('time-zone check passed', { zone, probeOffsetMin: offset, tzdata });
  }
}
