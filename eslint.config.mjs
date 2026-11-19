import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

/**
 * Four of this project's safety invariants are mechanical, so they are lint
 * rules rather than review habits. Each block below names the invariant it
 * enforces; see CLAUDE.md "Safety invariants" for why each one matters.
 */
const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,

  globalIgnores([
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    'drizzle/**',
    'coverage/**',
    // AppleDouble sidecars macOS writes on ExFAT volumes; not code.
    '**/._*',
  ]),

  {
    // Invariant 6: time is injected. Domain and job code take a Clock, so a
    // direct read of the wall clock makes a test unable to control time.
    files: ['src/**/*.ts', 'src/**/*.tsx', 'app/**/*.ts', 'app/**/*.tsx', 'scripts/**/*.ts'],
    ignores: ['src/server/clock.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          // Only the zero-argument form reads ambient time. `new Date(ms)` is
          // pure construction from a value a Clock already produced, so it
          // cannot make a test non-deterministic and domain code needs it to
          // turn a wall-clock answer into an instant.
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: 'Invariant 6: inject a Clock and call clock.now(). Only src/server/clock.ts may read the wall clock.',
        },
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message: 'Invariant 6: inject a Clock and call clock.now(). Only src/server/clock.ts may read the wall clock.',
        },
      ],
    },
  },

  {
    // Invariant 5: no real SMS outside the Twilio gateway, which is the two
    // gateway files ignored below.
    // Invariant: pg-boss is reachable only from the job runner, so handlers
    // stay plain functions a test can call directly.
    files: ['src/**/*.ts', 'src/**/*.tsx', 'app/**/*.ts', 'app/**/*.tsx', 'scripts/**/*.ts'],
    // The four files each invariant names as the only permitted importer:
    // boss.ts for pg-boss (invariant 3), the two gateway files for twilio
    // (invariant 5), and error-reporting.ts for the Sentry SDK (invariant 7:
    // telemetry, like the log, masks and redacts before anything leaves).
    // Everything else takes a port.
    ignores: [
      'src/server/jobs/boss.ts',
      'src/server/gateway/twilio-gateway.ts',
      'src/server/gateway/twilio-signature.ts',
      'src/server/error-reporting.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'twilio',
              message: 'Invariant 5: no real SMS outside the Twilio gateway. Use MessageGateway and FakeGateway.',
            },
            {
              name: 'pg-boss',
              message: 'Only src/server/jobs/boss.ts may import pg-boss. Handlers take an Enqueue port instead.',
            },
          ],
          patterns: [
            {
              group: ['@sentry/*'],
              message:
                'Only src/server/error-reporting.ts may import the Sentry SDK. Call reportError, or log at error level.',
            },
          ],
        },
      ],
    },
  },

  {
    // Invariant 1: no silent failure. Logging goes through the logger so that
    // every record is structured and phone numbers are masked.
    files: ['src/**/*.ts', 'src/**/*.tsx', 'app/**/*.ts', 'app/**/*.tsx'],
    ignores: ['src/server/log.ts'],
    rules: {
      'no-console': 'error',
    },
  },

  {
    // Seed and simulator are operator tools run by hand; their whole output is
    // meant for a terminal, so they print directly.
    files: ['scripts/**/*.ts', 'tests/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },

  {
    // Invariant 9, third layer of off switch (docs/DEVTOOLS.md): all dev-only
    // code lives in src/dev, app/dev and app/api/dev, and nothing else imports
    // it. Retiring the tools is then a delete of those folders and this block.
    //
    // DEVTOOLS.md names `no-restricted-imports` for this. That rule is already
    // configured above for the same files, and flat config replaces a rule's
    // options rather than merging them, so a second block would silently drop
    // the twilio and pg-boss bans. `import/no-restricted-paths` states the same
    // constraint as a zone, resolves the `@/` alias, and collides with nothing.
    files: ['src/**/*.ts', 'src/**/*.tsx', 'app/**/*.ts', 'app/**/*.tsx', 'scripts/**/*.ts'],
    ignores: ['src/dev/**', 'app/dev/**', 'app/api/dev/**'],
    rules: {
      'import/no-restricted-paths': [
        'error',
        {
          basePath: import.meta.dirname,
          zones: [
            {
              target: '.',
              from: './src/dev',
              message:
                'Invariant 9: only src/dev, app/dev and app/api/dev may import development tools, so deleting them leaves the rest of the project green.',
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
