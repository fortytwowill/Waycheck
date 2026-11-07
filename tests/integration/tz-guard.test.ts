import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { company, tzBaseline } from '@/server/db/schema';
import { TZ_PROBE_INSTANT, zoneOffsetMinutes } from '@/server/domain/tz';
import { assertTimeZoneAgreement, TimeZoneDisagreementError } from '@/server/tz-guard';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: two processes cannot disagree about a Company's time zone. The
 *     first to start records what it computes, every later one compares, and a
 *     mismatch refuses to start rather than scheduling a Check-in an hour from
 *     where the Traveller was told
 *   fails_when: a disagreeing process starts anyway, the baseline is overwritten
 *     by whoever started last, a second process records a duplicate instead of
 *     comparing, or a Company added later is never checked
 *   no_claim: does not prove two real runtimes disagree (that needs two Node
 *     builds; the difference is documented in docs/TESTING.md and was verified
 *     by hand against Node 22 and Node 26) and does not prove the processes call
 *     this, which is one line in each of worker.ts, watchdog.ts and
 *     instrumentation.ts
 */

const NOW = new Date('2026-07-15T16:00:00.000Z');
const ZONE = 'America/Edmonton';

let harness: Harness;
let fixture: Fixture;

beforeEach(async () => {
  harness = createHarness(NOW);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
});

function guard(process: string) {
  return assertTimeZoneAgreement({ db: harness.db, log: harness.log, process });
}

async function baselineFor(zone: string) {
  const [row] = await harness.db.select().from(tzBaseline).where(eq(tzBaseline.zone, zone));
  return row;
}

describe('the first process to start', () => {
  it('records what it computes for every Company zone', async () => {
    await guard('worker');

    const row = await baselineFor(ZONE);
    expect(row?.probeOffsetMin).toBe(zoneOffsetMinutes(ZONE));
    expect(row?.recordedBy).toBe('worker');
    expect(row?.tzdata).toBe(process.versions.tz ?? 'unknown');
  });

  it('records nothing when no Company is enrolled', async () => {
    await truncateAll(harness.db);

    await guard('worker');

    expect(await harness.db.select().from(tzBaseline)).toEqual([]);
  });
});

describe('a later process', () => {
  it('compares and starts when it agrees', async () => {
    await guard('worker');

    await expect(guard('web')).resolves.toBeUndefined();

    // Still the first writer's row: a later process compares, never overwrites.
    expect((await baselineFor(ZONE))?.recordedBy).toBe('worker');
    expect(await harness.db.select().from(tzBaseline)).toHaveLength(1);
  });

  it('refuses to start when it disagrees, naming both offsets and both tzdata', async () => {
    // Stands in for a runtime whose tzdata puts this zone an hour away, which is
    // exactly what tzdata 2026a and 2026e do for Edmonton after October 2026.
    await harness.db.insert(tzBaseline).values({
      zone: ZONE,
      probeOffsetMin: zoneOffsetMinutes(ZONE) - 60,
      tzdata: '2026a',
      recordedBy: 'worker',
      createdAt: NOW,
      updatedAt: NOW,
    });

    await expect(guard('web')).rejects.toThrow(TimeZoneDisagreementError);
    await expect(guard('web')).rejects.toThrow(/disagrees with the rest of Waycheck/);
    await expect(guard('web')).rejects.toThrow(new RegExp(TZ_PROBE_INSTANT.toISOString()));
    await expect(guard('web')).rejects.toThrow(/2026a/);
  });

  it('leaves the baseline alone when it refuses', async () => {
    const wrong = zoneOffsetMinutes(ZONE) - 60;
    await harness.db.insert(tzBaseline).values({
      zone: ZONE,
      probeOffsetMin: wrong,
      tzdata: '2026a',
      recordedBy: 'worker',
      createdAt: NOW,
      updatedAt: NOW,
    });

    await expect(guard('web')).rejects.toThrow(TimeZoneDisagreementError);

    // A process that refused must not have "fixed" the reference on its way out.
    expect((await baselineFor(ZONE))?.probeOffsetMin).toBe(wrong);
  });
});

describe('a Company added later', () => {
  it('has its zone recorded by whichever process sees it first', async () => {
    await guard('worker');

    // A second Company in a different zone, enrolled after the first startup.
    await harness.db.insert(company).values({
      name: 'Second Co',
      timeZone: 'America/Toronto',
      smsNumber: '+14165550100',
    });

    await guard('web');

    expect((await baselineFor('America/Toronto'))?.recordedBy).toBe('web');
    expect((await baselineFor(ZONE))?.recordedBy).toBe('worker');
    expect(fixture.company.timeZone).toBe(ZONE);
  });
});
