import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { databaseTargetProblem, readEnvFile, sameDatabase } from '../../src/server/db/target';

const TEST_DB = 'postgres://waycheck:waycheck@localhost:5433/waycheck_test';
const DEV_DB = 'postgres://waycheck:waycheck@localhost:5434/waycheck';
const FILE = { DATABASE_URL: DEV_DB, DATABASE_URL_TEST: TEST_DB };

describe('databaseTargetProblem', () => {
  // protects: the leftover export from a test run cannot silently retarget migrations
  // fails_when: an exported test database is accepted while .env says something else
  it('refuses when the shell exports the test database and .env says otherwise', () => {
    const problem = databaseTargetProblem({
      exported: TEST_DB,
      exportedTest: undefined,
      file: FILE,
      allowTest: false,
    });

    expect(problem).toContain('refusing to run against the test database');
    expect(problem).toContain('unset DATABASE_URL');
  });

  // protects: CI exports DATABASE_URL and DATABASE_URL_TEST on one database and has no .env
  // fails_when: a checkout without .env is refused
  it('allows the test database when there is no .env to override', () => {
    expect(
      databaseTargetProblem({ exported: TEST_DB, exportedTest: TEST_DB, file: {}, allowTest: false }),
    ).toBeNull();
  });

  // protects: a .env that deliberately names the test database still works
  // fails_when: the same URL in .env and the shell is refused
  it('allows the test database when .env asks for it too', () => {
    expect(
      databaseTargetProblem({
        exported: TEST_DB,
        exportedTest: undefined,
        file: { DATABASE_URL: TEST_DB, DATABASE_URL_TEST: TEST_DB },
        allowTest: false,
      }),
    ).toBeNull();
  });

  // protects: the documented escape hatch for migrating the test database on purpose
  // fails_when: ALLOW_TEST_DB is ignored
  it('allows it when ALLOW_TEST_DB is set', () => {
    expect(
      databaseTargetProblem({ exported: TEST_DB, exportedTest: undefined, file: FILE, allowTest: true }),
    ).toBeNull();
  });

  // protects: a normal development export keeps working
  // fails_when: an exported development database is refused
  it('allows an export that is not the test database', () => {
    expect(
      databaseTargetProblem({ exported: DEV_DB, exportedTest: undefined, file: FILE, allowTest: false }),
    ).toBeNull();
  });
});

describe('sameDatabase', () => {
  it('treats the loopback spellings as one server and keeps ports and names apart', () => {
    expect(
      sameDatabase(
        'postgres://u:p@localhost:5433/waycheck_test',
        'postgres://u:p@127.0.0.1:5433/waycheck_test',
      ),
    ).toBe(true);
    expect(sameDatabase(TEST_DB, 'postgres://u:p@localhost:5434/waycheck_test')).toBe(false);
    expect(sameDatabase(TEST_DB, DEV_DB)).toBe(false);
  });

  // protects: an omitted port is the Postgres default, so the guard still fires
  // fails_when: 'postgres://h/db' and 'postgres://h:5432/db' compare as different databases
  it('treats an omitted port as 5432', () => {
    expect(sameDatabase('postgres://h/waycheck_test', 'postgres://h:5432/waycheck_test')).toBe(true);
    expect(sameDatabase('postgres://h/waycheck_test', 'postgres://h:5433/waycheck_test')).toBe(false);
  });
});

describe('the refusal message', () => {
  // protects: the message is pasted into issues, so no password may appear in it
  // fails_when: a userinfo or query-string password reaches the message
  it('never echoes a password, from the userinfo or the query', () => {
    for (const exported of [
      'postgres://waycheck:sekret@localhost:5433/waycheck_test',
      'postgres://localhost:5433/waycheck_test?password=sekret',
      'postgres://waycheck:sekret@localhost:5433/waycheck_test?sslpassword=sekret',
    ]) {
      const problem = databaseTargetProblem({
        exported,
        exportedTest: TEST_DB,
        file: FILE,
        allowTest: false,
      });

      expect(problem).toContain('localhost:5433/waycheck_test');
      expect(problem).not.toContain('sekret');
    }
  });

  // protects: an unparseable value must not be echoed either
  // fails_when: the raw string is returned when the URL cannot be parsed
  it('does not echo a value that cannot be parsed', () => {
    const problem = databaseTargetProblem({
      exported: 'not a url with sekret in it',
      exportedTest: 'not a url with sekret in it',
      file: FILE,
      allowTest: false,
    });

    expect(problem).toContain('could not be parsed');
    expect(problem).not.toContain('sekret');
  });

  // protects: a URL without `//` parses its userinfo into the path
  // fails_when: the path is echoed and carries the password with it
  it('does not echo the path of a URL without a host', () => {
    const exported = 'postgres:waycheck:sekret@localhost:5433/waycheck_test';
    const problem = databaseTargetProblem({
      exported,
      exportedTest: exported,
      file: FILE,
      allowTest: false,
    });

    expect(problem).toContain('without a host');
    expect(problem).not.toContain('sekret');
  });
});

describe('readEnvFile', () => {
  it('reads plain, quoted and exported lines and skips comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waycheck-env-'));
    const path = join(dir, '.env');
    writeFileSync(
      path,
      '# comment\nDATABASE_URL=postgres://u:p@h:1/plain\nQUOTED="a b"\nexport EXPORTED=x\nEMPTY=\n',
    );

    try {
      expect(readEnvFile(path)).toEqual({
        DATABASE_URL: 'postgres://u:p@h:1/plain',
        QUOTED: 'a b',
        EXPORTED: 'x',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns nothing when the file is absent', () => {
    expect(readEnvFile('/tmp/waycheck-no-such-env-file')).toEqual({});
  });
});
