import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';

import { assertDevTools, DevToolsDisabledError, isLocalHost } from '@/dev/guard';
import { collectConsoleState, enrolledPeople, findSimulationTarget } from '@/dev/queries';
import { ConfigError, loadConfig, resetConfigCache, type Config } from '@/server/config';
import { insertOutbound } from '@/server/db/repo/message-log';
import { journey } from '@/server/db/schema';

import { POST } from '../../app/api/dev/simulate/route';
import { GET } from '../../app/api/dev/state/route';
import { createHarness, seedFixture, truncateAll, testDbUrl, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: safety invariant 9, development tools never reach production. The
 *     startup guard refuses the production-plus-flag combination, assertDevTools
 *     refuses a non-local host or a cleared flag, and a dev route answers 404
 *     rather than serving anything when either refusal applies
 *   fails_when: the app starts with NODE_ENV=production and DEV_TOOLS_ENABLED=true,
 *     a dev route answers a request whose host is not local, a dev route serves
 *     data while the flag is false, or a 403 leaks the route's existence
 *   no_claim: does not prove the /dev page itself renders (that is a React server
 *     component exercised by hand), does not prove the Jobs tab reads real pg-boss
 *     rows (the pgboss schema is created by the worker, not by this test), and
 *     proves nothing about the compose profiles, which are checked by inspection
 */

const START = new Date('2026-07-15T16:00:00.000Z');

/** A host header a real browser on the developer's machine would send. */
const LOCAL_HOST = 'localhost:3000';

const BASE_ENV = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://waycheck:waycheck@localhost:5434/waycheck',
} as const;

function configWith(overrides: Readonly<Record<string, string>>): Config {
  return loadConfig({ ...BASE_ENV, ...overrides });
}

const devToolsOn = (): Config => configWith({ DEV_TOOLS_ENABLED: 'true' });

let harness: Harness;
let fixture: Fixture;

beforeAll(() => {
  harness = createHarness(START);
});

beforeEach(async () => {
  await truncateAll(harness.db);
  harness = createHarness(START);
  fixture = await seedFixture(harness.db);
});

describe('startup guard', () => {
  it('refuses to start with NODE_ENV=production and DEV_TOOLS_ENABLED=true', () => {
    expect(() => configWith({ NODE_ENV: 'production', DEV_TOOLS_ENABLED: 'true' })).toThrow(
      ConfigError,
    );
  });

  it('starts in production when the flag is false', () => {
    expect(
      configWith({
        NODE_ENV: 'production',
        DEV_TOOLS_ENABLED: 'false',
        BUG_REPORT_PROXY_SECRET: 'x'.repeat(32),
      }).devToolsEnabled,
    ).toBe(false);
  });
});

describe('assertDevTools', () => {
  it('passes for a local host with the flag on', () => {
    expect(() => assertDevTools(LOCAL_HOST, devToolsOn())).not.toThrow();
    expect(() => assertDevTools('127.0.0.1:3000', devToolsOn())).not.toThrow();
    expect(() => assertDevTools('[::1]:3000', devToolsOn())).not.toThrow();
  });

  it('fails for a non-local host even with the flag on', () => {
    expect(() => assertDevTools('waycheck.example.com', devToolsOn())).toThrow(
      DevToolsDisabledError,
    );
    // A host that merely starts with a local name is not local.
    expect(() => assertDevTools('localhost.example.com', devToolsOn())).toThrow(
      DevToolsDisabledError,
    );
    expect(() => assertDevTools('10.0.0.7:3000', devToolsOn())).toThrow(DevToolsDisabledError);
  });

  it('fails for a missing host', () => {
    expect(() => assertDevTools(null, devToolsOn())).toThrow(DevToolsDisabledError);
    expect(() => assertDevTools('', devToolsOn())).toThrow(DevToolsDisabledError);
  });

  it('fails when the flag is off, whatever the host', () => {
    expect(() => assertDevTools(LOCAL_HOST, configWith({ DEV_TOOLS_ENABLED: 'false' }))).toThrow(
      DevToolsDisabledError,
    );
    expect(() => assertDevTools(LOCAL_HOST, configWith({}))).toThrow(DevToolsDisabledError);
  });

  it('fails in production, which no config can reach with the flag on', () => {
    // The startup guard already refuses this combination, so the only way here
    // is a Config built by hand. The check stays as the second line of defence.
    const smuggled: Config = { ...devToolsOn(), nodeEnv: 'production' };
    expect(() => assertDevTools(LOCAL_HOST, smuggled)).toThrow(DevToolsDisabledError);
  });

  it('classifies hosts without a guard', () => {
    expect(isLocalHost('localhost')).toBe(true);
    expect(isLocalHost('127.0.0.1')).toBe(true);
    expect(isLocalHost('::1')).toBe(true);
    expect(isLocalHost('0.0.0.0')).toBe(false);
    expect(isLocalHost(undefined)).toBe(false);
  });
});

describe('dev routes', () => {
  const saved = { url: process.env.DATABASE_URL, flag: process.env.DEV_TOOLS_ENABLED };

  function setFlag(value: string): void {
    // The route reads the process config, so the flag is set on the environment
    // and the cache cleared, the same way a restart would change it.
    process.env.DATABASE_URL = testDbUrl();
    process.env.DEV_TOOLS_ENABLED = value;
    resetConfigCache();
  }

  afterAll(() => {
    process.env.DATABASE_URL = saved.url;
    process.env.DEV_TOOLS_ENABLED = saved.flag;
    resetConfigCache();
  });

  it('returns 404 when the flag is off', async () => {
    setFlag('false');
    const response = await GET(new Request(`http://${LOCAL_HOST}/api/dev/state`));
    expect(response.status).toBe(404);
  });

  it('returns 404 for a non-local host with the flag on', async () => {
    setFlag('true');
    const response = await GET(new Request('http://waycheck.example.com/api/dev/state'));
    expect(response.status).toBe(404);
  });

  it('serves the console state for a local host with the flag on', async () => {
    setFlag('true');
    await insertOutbound(
      harness.db,
      {
        companyId: fixture.company.id,
        personId: fixture.traveller.id,
        purpose: 'checkin_prompt',
        body: 'Waycheck check-in 1 of 2: reply OK if you are safe.',
        dedupeKey: 'checkin_prompt:dev-console',
      },
      harness.clock.now(),
    );

    const response = await GET(new Request(`http://${LOCAL_HOST}/api/dev/state`));
    expect(response.status).toBe(200);

    const body = (await response.json()) as Awaited<ReturnType<typeof collectConsoleState>>;
    expect(body.messages.map((row) => row.purpose)).toContain('checkin_prompt');
  });

  function simulatePost(
    origin: string,
    form: Readonly<Record<string, string>>,
    requestOrigin?: string,
  ): Request {
    const body = new FormData();
    for (const [key, value] of Object.entries(form)) {
      body.set(key, value);
    }
    return new Request(`${origin}/api/dev/simulate`, {
      method: 'POST',
      body,
      ...(requestOrigin ? { headers: { origin: requestOrigin } } : {}),
    });
  }

  // protects: a page served by another local dev server cannot drive the simulator
  // fails_when: an Origin on a different local port is accepted
  // no_claim: does not cover the browser's own form encoding
  it('refuses a simulated text from another local port', async () => {
    setFlag('true');
    const response = await POST(
      simulatePost(
        `http://${LOCAL_HOST}`,
        { personId: fixture.traveller.id, body: 'JOURNEY' },
        'http://localhost:8080',
      ),
    );
    expect(response.status).toBe(403);
  });

  // protects: the dev console's own form still works
  // fails_when: the same-origin request is refused
  // no_claim: does not cover the rendered page
  it('accepts a simulated text from the console’s own origin', async () => {
    setFlag('true');
    const response = await POST(
      simulatePost(
        `http://${LOCAL_HOST}`,
        { personId: fixture.traveller.id, body: 'JOURNEY' },
        `http://${LOCAL_HOST}`,
      ),
    );
    expect(response.status).toBe(303);
  });

  it('refuses a simulated text when the flag is off', async () => {
    setFlag('false');
    const response = await POST(
      simulatePost(`http://${LOCAL_HOST}`, { personId: fixture.traveller.id, body: 'JOURNEY' }),
    );
    expect(response.status).toBe(404);
  });

  it('refuses a simulated text from a non-local host', async () => {
    setFlag('true');
    const response = await POST(
      simulatePost('http://waycheck.example.com', {
        personId: fixture.traveller.id,
        body: 'JOURNEY',
      }),
    );
    expect(response.status).toBe(404);
  });

  it('rejects an empty or malformed simulated text before touching the queue', async () => {
    setFlag('true');
    const empty = await POST(
      simulatePost(`http://${LOCAL_HOST}`, { personId: fixture.traveller.id, body: '   ' }),
    );
    expect(empty.status).toBe(400);

    const nonsense = await POST(
      simulatePost(`http://${LOCAL_HOST}`, { personId: 'not-a-uuid', body: 'JOURNEY' }),
    );
    expect(nonsense.status).toBe(400);
  });
});

describe('console queries', () => {
  it('lists the newest messages first, with the person they concern', async () => {
    for (const seq of [1, 2]) {
      await insertOutbound(
        harness.db,
        {
          companyId: fixture.company.id,
          personId: fixture.traveller.id,
          purpose: 'checkin_prompt',
          body: `Check-in ${seq}`,
          dedupeKey: `checkin_prompt:dev:${seq}`,
        },
        new Date(START.getTime() + seq * 60_000),
      );
    }

    const state = await collectConsoleState(harness.db);
    expect(state.messages.map((row) => row.body)).toEqual(['Check-in 2', 'Check-in 1']);
    expect(state.messages[0]?.person).toBe('Taylor Traveller');
    expect(state.messages[0]?.status).toBe('pending');
  });

  it('lists a Journey with its Check-ins', async () => {
    const [row] = await harness.db
      .insert(journey)
      .values({
        companyId: fixture.company.id,
        travellerId: fixture.traveller.id,
        monitorId: fixture.monitor.id,
        state: 'declaring',
        declarationStep: 'start_point',
      })
      .returning();
    expect(row).toBeDefined();

    const state = await collectConsoleState(harness.db);
    expect(state.journeys).toHaveLength(1);
    expect(state.journeys[0]?.state).toBe('declaring');
    expect(state.journeys[0]?.checkIns).toEqual([]);
  });

  it('reports why the Jobs tab is empty rather than hiding it', async () => {
    // Invariant 1: no silent failure. The pgboss schema is created the first
    // time the worker starts, so which branch runs depends on whether a worker
    // has ever touched this database. Both must carry information.
    const { jobs } = await collectConsoleState(harness.db);
    if ('unavailable' in jobs) {
      expect(jobs.unavailable).toContain('pgboss');
    } else {
      expect(jobs.rows.every((job) => job.queue.length > 0)).toBe(true);
    }
  });

  it('finds the two numbers a simulated text needs', async () => {
    const target = await findSimulationTarget(harness.db, fixture.traveller.id);
    expect(target).toEqual({ to: fixture.company.smsNumber, from: fixture.traveller.phone });
  });

  it('refuses to invent a sender for a person who is not enrolled', async () => {
    expect(
      await findSimulationTarget(harness.db, '00000000-0000-4000-8000-000000000000'),
    ).toBeUndefined();
  });

  it('offers every enrolled person to the Simulate form', async () => {
    const people = await enrolledPeople(harness.db);
    expect(people.map((p) => p.role).sort()).toEqual(['monitor', 'traveller']);
    // The form shows a masked number: the console is a dev tool, not a directory.
    expect(people.map((p) => p.phone)).toEqual(expect.arrayContaining(['***0101', '***0102']));
  });
});
