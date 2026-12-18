import { afterAll, afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createLogger } from '@/server/log';
import {
  reportError,
  scrubEvent,
  startErrorReporting,
  stopErrorReporting,
} from '@/server/error-reporting';

/**
 * A stand-in for Sentry: an HTTP server on a loopback port that records every
 * request's URL and body. No sleeping anywhere — `stopErrorReporting` is what
 * waits for delivery.
 */
let server: http.Server | undefined;
let port = 0;
let requests: Array<{ url: string; body: string }> = [];

function startCollector(): Promise<void> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({ url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      port = (server!.address() as AddressInfo).port;
      resolve();
    });
  });
}

afterAll(() => {
  server?.close();
});

afterEach(async () => {
  await stopErrorReporting(2000);
  requests = [];
});

/** Always starts as 'web': the other two attach crash handlers that outlive stop. */
function start(): void {
  startErrorReporting({ sentryDsn: `http://testkey@127.0.0.1:${port}/1`, nodeEnv: 'production' }, 'web');
}

/** Bodies of the delivered event envelopes. */
function events(): string[] {
  return requests.filter((r) => r.body.includes('"type":"event"')).map((r) => r.body);
}

describe('error reporting', () => {
  // protects: an installation without SENTRY_DSN sends nothing anywhere
  // fails_when: a missing key starts the SDK and error lines leak to a stranger
  // no_claim: does not prove every no-op path, only the unset-DSN one
  it('does nothing without a DSN', async () => {
    await startCollector();
    startErrorReporting({ sentryDsn: undefined, nodeEnv: 'production' }, 'web');
    reportError(new Error('boom'), {});
    await stopErrorReporting(2000);
    expect(requests).toHaveLength(0);
  });

  // protects: the installer's own Sentry project receiving a reported error
  // fails_when: the envelope never arrives or carries the wrong process tag
  // no_claim: does not prove delivery to real Sentry, only to an HTTP sink
  it('delivers one reported error tagged with the process', async () => {
    await startCollector();
    start();
    reportError(new Error('the gateway refused'), {});
    await stopErrorReporting(2000);

    const delivered = events();
    expect(delivered).toHaveLength(1);
    expect(requests[0]!.url.startsWith('/api/1/envelope/')).toBe(true);
    expect(delivered[0]).toContain('the gateway refused');
    expect(delivered[0]).toContain('"process":"web"');
  });

  // protects: invariant 7 for telemetry, phone-like numbers never leave the process
  // fails_when: a Traveller's number arrives at Sentry in full
  // no_claim: does not mask non-text event parts, which hold no free text
  it('masks phone-like digit runs before sending', async () => {
    await startCollector();
    start();
    reportError(new Error('send to +14035550101 failed'), { note: 'call 14035550101' });
    await stopErrorReporting(2000);

    const body = events()[0] ?? '';
    expect(body).toContain('***0101');
    expect(body).not.toContain('4035550101');
  });

  // protects: request data and user data are dropped from every event
  // fails_when: a sign-in URL or user id leaves the process in an envelope
  // no_claim: does not prove the live SDK passes request or user at all
  it('scrubs request and user parts and keeps the event id', () => {
    const scrubbed = scrubEvent({
      type: undefined,
      event_id: '1234567890123456' + '7890123456789012',
      message: 'x',
      request: { url: 'https://a/b?token=t' },
      user: { id: 'u' },
    } as Parameters<typeof scrubEvent>[0]);

    expect('request' in scrubbed).toBe(false);
    expect('user' in scrubbed).toBe(false);
    expect(scrubbed.event_id).toBe('1234567890123456' + '7890123456789012');
  });

  // protects: a Sentry outage delays the operator's error, never the process
  // fails_when: reportError throws, or stopping never resolves
  // no_claim: does not prove retry behaviour against a real outage
  it('survives an unreachable Sentry without throwing', async () => {
    await startCollector();
    const deadPort = port;
    const closed = Promise.withResolvers<void>();
    server!.once('close', () => closed.resolve());
    server!.close();
    server = undefined;
    await closed.promise;

    startErrorReporting({ sentryDsn: `http://testkey@127.0.0.1:${deadPort}/1`, nodeEnv: 'production' }, 'web');
    expect(() => reportError(new Error('into the void'), {})).not.toThrow();
    await expect(stopErrorReporting(2000)).resolves.toBeUndefined();
  });

  // protects: every error-level log line reaches Sentry, warns do not
  // fails_when: an operator's Sentry misses the errors the container log shows
  // no_claim: does not prove redaction of secret fields, which log.ts already does
  it('reports error-level log lines only, with masking', async () => {
    await startCollector();
    start();
    const log = createLogger({
      level: 'debug',
      now: () => new Date('2026-07-15T16:00:00.000Z'),
      sink: () => undefined,
    });
    log.warn('w', { error: new Error('warned') });
    log.error('worker: the heartbeat write failed', { error: new Error('db gone'), to: '+14035550101' });
    await stopErrorReporting(2000);

    const delivered = events();
    expect(delivered).toHaveLength(1);
    const body = delivered[0] ?? '';
    expect(body).toContain('db gone');
    expect(body).toContain('worker: the heartbeat write failed');
    expect(body).toContain('***0101');
    expect(body).not.toContain('warned');
    expect(body).not.toContain('4035550101');
  });

  // protects: a request error carries the route pattern but never the real path
  // fails_when: a token or cookie in the URL or headers reaches Sentry
  // no_claim: does not prove edge-runtime behaviour, which the guard skips
  it('reports a request error with the route pattern, not the real path', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    const { onRequestError } = await import('../../instrumentation');

    await startCollector();
    start();
    await onRequestError(
      new Error('render failed'),
      { path: '/enrol/abc?token=SECRET-TOKEN', method: 'GET', headers: { cookie: 'session=SECRET-COOKIE' } },
      { routerKind: 'App Router', routePath: '/enrol/[token]', routeType: 'render', revalidateReason: undefined },
    );
    await stopErrorReporting(2000);

    const delivered = events();
    expect(delivered).toHaveLength(1);
    const body = delivered[0] ?? '';
    expect(body).toContain('render failed');
    expect(body).toContain('/enrol/[token]');
    expect(body).not.toContain('SECRET-TOKEN');
    expect(body).not.toContain('SECRET-COOKIE');
  });

  // protects: one failure surfaces as one event even when it takes two paths
  // fails_when: the dedupe integration is dropped and Sentry counts one error twice
  // no_claim: does not prove dedupe across different errors
  it('reports one error through the logger and a request once', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    const { onRequestError } = await import('../../instrumentation');

    await startCollector();
    start();
    const log = createLogger({
      level: 'debug',
      now: () => new Date('2026-07-15T16:00:00.000Z'),
      sink: () => undefined,
    });
    const error = new Error('once');
    log.error('x', { error });
    await onRequestError(
      error,
      { path: '/x', method: 'GET', headers: {} },
      { routerKind: 'App Router', routePath: '/x', routeType: 'render', revalidateReason: undefined },
    );
    await stopErrorReporting(2000);

    expect(events()).toHaveLength(1);
  });

  afterEach(() => {
    delete process.env.NEXT_RUNTIME;
  });
});
