import { defineConfig } from 'drizzle-kit';

import { assertLocalDatabaseTarget } from './src/server/db/target';

/**
 * Migrations are generated, reviewed and committed. Never edit an applied
 * migration, and never run `drizzle-kit push` against a shared database
 * (docs/DATABASE.md).
 *
 * The URL is read straight from the environment rather than through
 * src/server/config.ts: drizzle-kit runs as its own process before the app
 * exists, and importing the app config would pull in validation it does not need.
 */
assertLocalDatabaseTarget('db:migrate');
const url = process.env.DATABASE_URL;

if (!url) {
  throw new Error('DATABASE_URL is required to run drizzle-kit. Copy .env.example to .env.');
}

export default defineConfig({
  schema: './src/server/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
