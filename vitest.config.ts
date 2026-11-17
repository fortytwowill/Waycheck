import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Open question 1 from issue #2, answered here: the coverage provider is v8,
 * and the 80% floor is scoped to src/server/domain rather than the whole repo.
 * The domain is the pure, fully testable layer; holding the scaffold and the
 * React shell to the same number would measure the wrong thing.
 */
export default defineConfig({
  resolve: {
    alias: {
      // Mirrors the "@/*" path in tsconfig.json. Set by hand so the test run
      // needs no extra resolver dependency.
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // `._*` are the AppleDouble sidecars macOS writes beside every file on an
    // ExFAT volume. They are not code.
    exclude: [...configDefaults.exclude, '**/._*'],
    // Puts `.env` on process.env so the integration tests can find
    // DATABASE_URL_TEST. See tests/setup.ts.
    setupFiles: ['tests/setup.ts'],
    // Integration tests share one test database and truncate it in beforeEach,
    // so two test files running at once would empty each other's fixtures.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/server/domain/**/*.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        'src/server/domain/**/*.ts': {
          lines: 80,
        },
      },
    },
  },
});
