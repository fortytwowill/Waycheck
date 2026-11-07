import { getAuth } from '@/server/auth';
import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { createLogger } from '@/server/log';

/**
 * The Better Auth route: sign-in (magic link), session, sign-out. The magic
 * link email is the credential; nothing here touches a Traveller's phone.
 *
 * The instance is built lazily inside the handler, never at module scope: a
 * production build machine has no database and no signing secret, and page
 * data collection must not need either.
 */

function authForRequest() {
  const config = getConfig();
  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'auth' },
  );
  return getAuth(config, log);
}

export async function GET(request: Request): Promise<Response> {
  return authForRequest().handler(request);
}

export async function POST(request: Request): Promise<Response> {
  return authForRequest().handler(request);
}
