# Bun as runtime and package manager

Waycheck's web, worker and watchdog processes run on Bun, and Bun installs the dependencies from `bun.lock`. Node.js and pnpm are gone from the development loop, the image and CI, with one exception: test coverage. Next.js, Postgres, Drizzle, pg-boss, vitest and Kiri stay as they were; no schema, API contract or framework changed, and no Bun-only API entered the application code. `bun.lock` was converted from `pnpm-lock.yaml` with `bun pm migrate`, which kept every locked version: the two lockfiles list the same 688 package versions. The install controls carry over: `trustedDependencies` is exactly pnpm's `allowBuilds` (esbuild, protobufjs), and the one-day minimum release age stays with the same `twilio@6.3.0` exception. Every script runs through `bun run`; a bare `bun test` would start Bun's own test runner instead of vitest.

The install layout is hoisted, not the strict layout pnpm used. Bun's isolated layout passed every gate and ran in production mode, but under `bun run dev` Next.js loads `pg`, pg-boss's driver, through a symlink in `.next/dev/node_modules`, and Bun 1.4.4 resolves `pg`'s own dependencies from the symlink's location rather than the real folder, so every development route that queues a job failed with `Cannot find module 'pg-types'`. Node follows the symlink first, which is why pnpm never hit it. The cost: app code can now import a package that only arrives as another package's dependency, and nothing in the gates catches that; check new imports against `package.json` in review. Revisit when a Bun release resolves symlinked externals the way Node does.

Coverage stays on Node. vitest's v8 coverage provider reads the V8 engine's counters, and Bun runs JavaScriptCore, so CI installs Node 22 for the single `bunx vitest run --coverage` step. The plain test run, `bun run test`, runs its tests on Bun, and passed three times with the same 786 tests as on Node.

Time zone data decided the shape of the image. Bun 1.4.4 on Linux carries time zone data older than tzdata 2026e and reads `America/Edmonton` one hour wrong for any date after October 2026, which would schedule every Alberta Check-in an hour off. The offsets in minutes from UTC at 2027-01-15T12:00Z:

| Runtime | Time zone data | Edmonton |
|---|---|---|
| Node 22 in `node:22-bookworm-slim` | 2026e | -360 |
| Bun 1.4.4 on macOS (reads the system's data) | not reported | -360 |
| Node 26.5.0 on macOS | 2026a | -420 |
| Bun 1.4.4 on Linux, its own data | not reported | -420 |
| Bun 1.4.4 on Linux with `ICU_TIMEZONE_FILES_DIR` at ICU 2026f | not reported | -360 |

The image therefore downloads ICU's 2026f time zone files, pinned by commit and SHA-256, and its last build step fails unless Edmonton reads 06:00. The alternative, keeping Node for the three processes, would have kept the old runtime for exactly the code that matters most. Bun does not report a tzdata version, so `tz_baseline.tzdata` reads `unknown` on Bun; `src/server/tz-guard.ts` still compares the offsets themselves, so a disagreement between processes is still refused. Updating the files is in `docs/DEPLOYMENT.md`.

Two small differences in HTTP responses come from the engine, not from Waycheck code. Bun's `Response.json` sends `application/json;charset=utf-8` where Node sent `application/json`. A route that returns the JSON parser's own error message, such as `POST /api/bug-reports` with a broken body, now says `JSON Parse error: Unexpected EOF` instead of `Unexpected end of JSON input`. Every status code, redirect and other body was identical, and the magic-link sign-in, Console APIs, Excel workbook, outbox, Degraded Mode drill and clean shutdown behaved the same.

Measured on one Apple Silicon Mac, same code and the same throwaway Postgres for both, medians of the runs shown. Load is `ab -n 3000 -c 20`; `/api/health` makes one database round trip per request.

| Metric | Node 26.5.0 + pnpm 11.8.0 | Bun 1.4.4 |
|---|---|---|
| Install, warm cache (s, 1 run) | 5.59 | 1.51 |
| Production build (s, 3 runs) | 12.07 | 13.72 |
| Build peak memory (MB) | 1700 | 1731 |
| Test suite (s, 3 runs) | 23.58 | 21.42 |
| Web start, cold (ms) | 669 | 434 |
| Web start, warm (ms, 4 runs) | 750 | 699 |
| Web idle memory (MB, 5 runs) | 114.0 | 78.3 |
| `/sign-in` requests per second | 5259 | 7664 |
| `/sign-in` mean / p95 latency (ms) | 3.80 / 6 | 2.61 / 4 |
| `/api/health` requests per second | 2512 | 4349 |
| `/api/health` mean / p95 latency (ms) | 7.96 / 13 | 4.60 / 9 |
| Web peak memory under `/api/health` load (MB) | 292 | 304 |
| Worker ready (ms, 5 runs) | 1138 | 363 |
| Worker idle memory (MB) | 155 | 61 |
| Watchdog idle memory (MB) | 141 | 43 |

Bun builds slightly slower and peaks a little higher under load; everything else is faster or smaller. The Bun column is the hoisted layout; an earlier run with the isolated layout measured `/api/health` at 6229 requests per second and web idle memory at 147 MB, so single-run numbers on a laptop move by that much. They are a comparison, not a capacity plan.
