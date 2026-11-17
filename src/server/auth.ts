import { randomUUID } from 'node:crypto';

import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { magicLink, organization } from 'better-auth/plugins';

import type { Config } from './config';
import { getDb } from './db/client';
import * as schema from './db/schema';
import { createMailer } from './mail/create-mailer';
import type { Logger } from './log';
import type { Mailer } from './mail/mailer';

/**
 * Better Auth, per `docs/adr/0004`: each Company is one Better Auth
 * organization (the organization row shares the Company's UUID) and Admin,
 * Monitor and Approver are member roles. Sign-in is a magic link by email,
 * delivered through the same `Mailer` that carries the Undelivered Alert —
 * Mailpit in development, Resend in production.
 *
 * The console user tables live in `schema.ts` next to the domain tables.
 * Nothing here runs at import: building the instance touches the database and
 * the signing secret, so `getAuth` is called lazily, per request, and cached
 * on `globalThis` across Next.js hot reloads.
 */

/** The configured Better Auth instance. Consumers import this name. */
export type WaycheckAuth = ReturnType<typeof createAuth>;

const globalForAuth = globalThis as typeof globalThis & {
  __waycheckAuth?: WaycheckAuth;
};

/**
 * Resolves the signing secret. Invariant 7: production refuses to start
 * without it in the environment; development falls back to a per-boot random,
 * which simply signs everybody out when the web process restarts.
 */
function resolveSecret(config: Config): string {
  if (config.betterAuthSecret) {
    return config.betterAuthSecret;
  }
  if (config.nodeEnv === 'production') {
    throw new Error('BETTER_AUTH_SECRET is required when NODE_ENV=production.');
  }
  return randomUUID();
}

export function createAuth(config: Config, mailer: Mailer, log: Logger) {
  const { db } = getDb(config.databaseUrl);

  return betterAuth({
    secret: resolveSecret(config),
    baseURL: config.publicBaseUrl ?? 'http://localhost:3000',
    database: drizzleAdapter(db, {
      provider: 'pg',
      // The adapter looks its models up by key; they map onto the auth_-prefixed
      // tables the schema declares.
      schema: {
        user: schema.authUser,
        session: schema.authSession,
        account: schema.authAccount,
        verification: schema.authVerification,
        organization: schema.authOrganization,
        member: schema.authMember,
        invitation: schema.authInvitation,
      },
    }),
    emailVerification: {
      // The magic link itself proves control of the inbox; asking for a second
      // verified email would double the round trip for no gain.
      autoSignInAfterVerification: true,
    },
    plugins: [
      // Waycheck has one managing role; nothing Better Auth creates may bring `owner` back.
      organization({ creatorRole: 'admin' }),
      magicLink({
        sendMagicLink: async ({ email, url }) => {
          log.info('sign-in link emailed', { email });
          // The link is the credential, so the mail carries no other content.
          await mailer.send({
            to: email,
            subject: 'Waycheck sign-in link',
            text: `Sign in to Waycheck:\n\n${url}\n\nThis link works once and expires shortly.`,
          });
        },
      }),
    ],
  });
}

/** The web process's singleton. Lazy: call it inside the request, not at module scope. */
export function getAuth(config: Config, log: Logger): WaycheckAuth {
  globalForAuth.__waycheckAuth ??= createAuth(config, createMailer(config, log), log);
  return globalForAuth.__waycheckAuth;
}
