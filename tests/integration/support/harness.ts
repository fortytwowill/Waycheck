import { sql } from 'drizzle-orm';

import { FixedClock } from '@/server/clock';
import { loadConfig, type Config } from '@/server/config';
import { getDb, type Database } from '@/server/db/client';
import {
  allTables,
  company,
  fallback,
  person,
  type Company,
  type Person,
} from '@/server/db/schema';
import { FakeGateway } from '@/server/gateway/fake-gateway';
import { LogMailer } from '@/server/mail/log-mailer';
import { createLogger, type LogLevel, type Logger } from '@/server/log';
import type { Deps } from '@/server/deps';
import type { EnqueueOptions, QueueName } from '@/server/jobs/queues';

/**
 * Integration test harness: a real test database, a clock the test drives, a
 * gateway that records instead of sending, a logger that captures instead of
 * printing, and an Enqueue port that records instead of reaching pg-boss.
 *
 * docs/TESTING.md: no sleeping. Every timing case advances the clock and calls
 * the handler, so a test takes milliseconds and cannot flake on a timer.
 */

export function testDbUrl(): string {
  const url = process.env.DATABASE_URL_TEST;
  if (!url) {
    throw new Error(
      'DATABASE_URL_TEST is not set. Copy .env.example to .env and run: kiri compose up -d db-test',
    );
  }
  return url;
}

export function testDb(): Database {
  return getDb(testDbUrl()).db;
}

/** Empties every table. Called in beforeEach so no test depends on order. */
export async function truncateAll(db: Database): Promise<void> {
  const tables = sql.join(
    allTables.map((table) => sql`${table}`),
    sql`, `,
  );
  await db.execute(sql`truncate table ${tables} restart identity cascade`);
}

/**
 * Empties pg-boss's own queue table.
 *
 * The Waycheck tables are truncated between cases, but pg-boss's are not, so
 * jobs left behind by the durability and end-to-end tests stay in the test
 * database. Any test that asserts on whether a job is overdue has to start from
 * an empty queue, or it reads another file's leftovers as a stalled worker.
 */
export async function clearJobQueue(db: Database): Promise<void> {
  const present = await db.execute<{ present: boolean }>(
    sql`select to_regclass('pgboss.job') is not null as present`,
  );

  if (present[0]?.present === true) {
    await db.execute(sql`delete from pgboss.job`);
  }
}

export interface CapturedLog {
  readonly level: LogLevel;
  readonly msg: string;
  readonly [field: string]: unknown;
}

export interface RecordedJob {
  readonly queue: QueueName;
  readonly payload: unknown;
  readonly options: EnqueueOptions | undefined;
}

export interface Harness {
  readonly db: Database;
  readonly clock: FixedClock;
  readonly gateway: FakeGateway;
  /** Every email handed to `deps.mailer`, in order. Nothing is sent. */
  readonly mailer: LogMailer;
  readonly log: Logger;
  readonly config: Config;
  readonly deps: Deps;
  /** Every log record written through `deps.log`, newest last. */
  readonly logs: readonly CapturedLog[];
  /** Every job handed to `deps.enqueue`, in order. */
  readonly enqueued: readonly RecordedJob[];
}

/**
 * The environment an integration test runs against. Only DATABASE_URL matters
 * to the code under test; the timings stay at their defaults unless a test
 * overrides them, so the tests assert the shipped behaviour.
 */
function testConfig(overrides: Readonly<Record<string, string>> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl(),
    ...overrides,
  });
}

export function createHarness(
  start: Date,
  envOverrides: Readonly<Record<string, string>> = {},
): Harness {
  const db = testDb();
  const clock = new FixedClock(start);
  const config = testConfig(envOverrides);
  const logs: CapturedLog[] = [];
  const enqueued: RecordedJob[] = [];

  const log = createLogger({
    level: 'debug',
    now: () => clock.now(),
    sink: (line) => {
      logs.push(JSON.parse(line) as CapturedLog);
    },
  });

  const gateway = new FakeGateway({ log });
  const mailer = new LogMailer({ log });

  const deps: Deps = {
    db,
    clock,
    log,
    gateway,
    mailer,
    config,
    enqueue: async (queue, payload, options) => {
      enqueued.push({ queue, payload, options });
    },
  };

  return { db, clock, gateway, mailer, log, config, deps, logs, enqueued };
}

export interface Fixture {
  readonly company: Company;
  readonly traveller: Person;
  readonly monitor: Person;
}

/** The same Company, Monitor and Traveller that `bun run seed` creates. */
export async function seedFixture(db: Database): Promise<Fixture> {
  const [seededCompany] = await db
    .insert(company)
    .values({ name: 'Test Co', timeZone: 'America/Edmonton', smsNumber: '+14035550100' })
    .returning();
  if (!seededCompany) throw new Error('fixture: the Company insert returned no row');

  const people = await db
    .insert(person)
    .values([
      {
        companyId: seededCompany.id,
        name: 'Taylor Traveller',
        phone: '+14035550101',
        role: 'traveller',
        consent: 'granted',
      },
      {
        companyId: seededCompany.id,
        name: 'Morgan Monitor',
        phone: '+14035550102',
        role: 'monitor',
        consent: 'granted',
      },
    ])
    .returning();

  const traveller = people.find((p) => p.role === 'traveller');
  const monitor = people.find((p) => p.role === 'monitor');
  if (!traveller || !monitor) throw new Error('fixture: the person insert returned no row');

  // Position 1 on the Monitor list is the Monitor every new Journey gets.
  await db
    .insert(fallback)
    .values({ companyId: seededCompany.id, ladder: 'monitor', personId: monitor.id, position: 1 });

  return { company: seededCompany, traveller, monitor };
}
