import { afterEach, describe, expect, it } from 'vitest';

import { ConfigError, resetConfigCache } from '@/server/config';

import { register } from '../../instrumentation';

/**
 * card:
 *   protects: criterion 19 for the web process. The environment is validated
 *     before the first request, so a production deployment with development
 *     tools enabled refuses to start instead of serving one request first
 *   fails_when: `register` stops reading the config, or reads it without the
 *     production guard, which would let `/dev` reach production
 *   no_claim: does not prove Next.js calls `register` (that is the framework's
 *     contract, verified by hand against a built server), and says nothing about
 *     the worker, which validates in `src/worker.ts`
 */

/**
 * `process.env.NODE_ENV` is typed read-only by `next-env.d.ts`, so the
 * assignments go through this writable view of the same object.
 */
const env = process.env as Record<string, string | undefined>;

const SAVED = {
  NEXT_RUNTIME: env.NEXT_RUNTIME,
  NODE_ENV: env.NODE_ENV,
  DEV_TOOLS_ENABLED: env.DEV_TOOLS_ENABLED,
} as const;

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  resetConfigCache();
});

describe('web startup', () => {
  it('validates the environment on the Node runtime', async () => {
    env.NEXT_RUNTIME = 'nodejs';
    resetConfigCache();

    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses to start a production server with development tools enabled', async () => {
    env.NEXT_RUNTIME = 'nodejs';
    env.NODE_ENV = 'production';
    env.DEV_TOOLS_ENABLED = 'true';
    resetConfigCache();

    await expect(register()).rejects.toThrow(ConfigError);
  });

  it('reads nothing on the edge runtime, which has no server environment', async () => {
    env.NEXT_RUNTIME = 'edge';
    env.NODE_ENV = 'production';
    env.DEV_TOOLS_ENABLED = 'true';
    resetConfigCache();

    await expect(register()).resolves.toBeUndefined();
  });
});
