import { getAuth } from '@/server/auth';
import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { createLogger } from '@/server/log';

/**
 * The Better Auth route: sign-in (magic link), session, sign-out. The magic
 * link email is the credential; nothing here touches a Traveller's phone.
 */

const config = getConfig();
const auth = getAuth(
  config,
  createLogger({ level: config.logLevel, now: () => systemClock.now() }, { process: 'auth' }),
);

export const GET = auth.handler;
export const POST = auth.handler;
