import { existsSync } from 'node:fs';

/**
 * Integration tests need DATABASE_URL_TEST. The project keeps it in `.env`, and
 * vitest does not put a `.env` file on `process.env` by itself, so it is loaded
 * here with Node's own loader rather than a dotenv dependency.
 *
 * Absent `.env` is not an error: unit tests need no environment, and the
 * integration helper reports the missing variable with the command that fixes it.
 */
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}
