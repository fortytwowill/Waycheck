import { existsSync, readFileSync } from 'node:fs';

/**
 * Which database a local script is about to touch.
 *
 * Bun's `--env-file` never overrides a variable the shell already exports, so a
 * `DATABASE_URL` left over from running the tests silently redirects
 * `db:migrate` and `seed` at the test database. CI exports `DATABASE_URL` and
 * `DATABASE_URL_TEST` on purpose and has no `.env`, so the check only fires for
 * a local checkout whose `.env` says something else.
 */

/** The `KEY=VALUE` pairs of a `.env` file; `{}` when there is none. */
export function readEnvFile(path = '.env'): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }
  const pairs: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    pairs[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return pairs;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Whether two connection strings name the same database, loopback spellings and the default port aside. */
export function sameDatabase(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    const hostA = LOOPBACK.has(left.hostname) ? 'loopback' : left.hostname;
    const hostB = LOOPBACK.has(right.hostname) ? 'loopback' : right.hostname;
    const portA = left.port || '5432';
    const portB = right.port || '5432';
    return hostA === hostB && portA === portB && left.pathname === right.pathname;
  } catch {
    return a === b;
  }
}

export interface DatabaseTargetInput {
  readonly exported: string | undefined;
  readonly exportedTest: string | undefined;
  readonly file: Readonly<Record<string, string>>;
  readonly allowTest: boolean;
}

/** The refusal to show the user, or `null` when the script may run. */
export function databaseTargetProblem(input: DatabaseTargetInput): string | null {
  if (input.allowTest || !input.exported) return null;
  const test = input.exportedTest ?? input.file.DATABASE_URL_TEST;
  if (!test || !sameDatabase(input.exported, test)) return null;
  // `.env` asking for the test database is a deliberate local setup.
  const local = input.file.DATABASE_URL;
  if (!local || sameDatabase(local, test)) return null;
  return `refusing to run against the test database: DATABASE_URL is exported as ${describeDatabase(input.exported)}, which overrides .env. Run 'unset DATABASE_URL' to use .env, or set ALLOW_TEST_DB=1 if this is deliberate.`;
}

/** Throws when the shell's `DATABASE_URL` would defeat this checkout's `.env`. */
export function assertLocalDatabaseTarget(script: string): void {
  const problem = databaseTargetProblem({
    exported: process.env.DATABASE_URL,
    exportedTest: process.env.DATABASE_URL_TEST,
    file: readEnvFile(),
    allowTest: process.env.ALLOW_TEST_DB === '1',
  });
  if (problem) {
    throw new Error(`${script}: ${problem}`);
  }
}

/**
 * `host:port/database` for the message. Built from parsed parts, never from the
 * input string, so a password in the userinfo or the query cannot reach the
 * terminal or a log. A value without an authority (`postgres:user:pass@host/db`
 * puts the userinfo in the path) is not described at all.
 */
export function describeDatabase(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) {
      return 'a connection string without a host';
    }
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname}`;
  } catch {
    return 'a connection string that could not be parsed';
  }
}
