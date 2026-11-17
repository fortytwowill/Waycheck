# Build plan: thin slice

Written in the `/spec` issue format so it can be filed as the first GitHub issue under `fortytwowill/Waycheck` (private until launch). Not filed yet. Filing waits for the quality gate and your confirmation.

## Context

Companies need to know that a person driving alone is still fine. The full design is in `SPEC.md`. This slice proves the core loop end to end on the smallest surface: a Traveller declares a Journey by text, starts it, answers Check-ins, and the Monitor is told by text when a Check-in or Arrival is missed. Everything rides on durable timers and a transactional outbox, which are the parts that are hardest to retrofit.

**This slice is not safe for real travellers.** As scoped it had no Watchdog, no Voice Confirmation, no Live Board and no Undelivered Alert handling. The Watchdog, Voice Confirmation and the Undelivered Alert have since been built as the child issues listed below, and the Live Board has only its data layer, so the warning still stands until the Console lands. Test phone numbers only.

## Current state

Verified 2026-11-06: the slice below is built, along with the children listed under "Child issues that follow", on the branch `feat/foundation-outbox`, eleven commits ahead of `main` with a clean tree and no pull request yet. `docs/adr/` now holds nine ADRs. The gates are green: `pnpm typecheck` and `pnpm lint` report nothing, `pnpm test` runs 464 tests in 31 files and every one passes, coverage on `src/server/domain` is 99.59% of lines against the 80% floor set below, and the last three CI runs are green. No Twilio account is in use, `SMS_PROVIDER` defaults to `fake`, so no real SMS can be sent, and nothing here is safe for a real Traveller until the Console lands.

## Proposed change

Build a Next.js and Postgres project with a worker process, a fake message gateway and an inbound simulator. Behaviour, schema and module layout are fixed in `BACKEND.md` and `DATABASE.md`. Do not redesign them.

### Implementation order

Each step ends with a check. Do not start the next step until the check passes.

| # | Step | Check |
|---|---|---|
| 1 | Scaffold: pnpm, Next.js, strict TypeScript, eslint, vitest, use the existing `docker-compose.yml` (`db`, `db-test`, profile-gated tools) and pin its image tags, `.env.example`, `config.ts`, `clock.ts`, `log.ts`, `GET /api/health` | `bun run typecheck`, `bun run lint`, `bun run test` run green on the empty project; `GET /api/health` returns 200 with the database up |
| 2 | Schema and migrations from `DATABASE.md`; `bun run seed` | `bun run db:migrate` on a fresh database succeeds; running `bun run seed` twice leaves 1 Company, 1 Monitor, 1 Traveller |
| 3 | Domain functions: `phone`, `parse-time`, `reply`, `schedule`, `declaration`, `messages` with unit tests written first | all domain unit tests green; coverage on `src/server/domain` at least 80% |
| 4 | `transitions.ts` with the two edge tables | every allowed edge passes; every other edge throws `InvalidTransitionError` |
| 5 | Gateway interface, `FakeGateway`, outbox (`message_log` insert plus `message.send` and `message.sweep` jobs) | outbox integration tests green, including gateway-fails-twice and job-runs-twice |
| 6 | `handleInbound` and the declaration flow | declaration integration tests green |
| 7 | pg-boss setup, `START`, Check-in, Arrival and expiry jobs, `src/worker.ts` | Check-in, Arrival and durability integration tests green |
| 8 | `bun run sim` and the end-to-end test | the full-Journey test passes; a manual run with `bun run dev`, `bun run worker` and `bun run sim` prints every outbound text |
| 9 | Development tools from `DEVTOOLS.md`: `assertDevTools()`, startup guard, `/dev` console, `dev:tools` and `db:studio` scripts, eslint isolation rule | the guard tests pass; with the flag on, `/dev` shows a simulated Journey's messages; with it off, `/dev` returns 404; Mailpit starts with `bun run dev:tools` and its inbox opens |

## Acceptance criteria

1. `bun run typecheck`, `bun run lint` and `bun run test` exit 0 on a clean checkout with `kiri compose up -d db db-test`.
2. `bun run seed` run twice leaves exactly 3 rows across `company` and `person`.
3. A Traveller who texts `JOURNEY` and answers the five questions correctly ends with one `journey` row in state `ready` holding the declared start point, destination, departure, arrival and `hands_free = true`.
4. Answering `NO` to the hands-free question sets the Journey to `cancelled` with `close_reason = 'no_hands_free'` and sends one block message.
5. Three invalid answers in a row set the Journey to `cancelled` with `close_reason = 'bad_input'`.
6. A second `JOURNEY` text while a Journey is `declaring`, `ready` or `underway` creates no second Journey, and the database refuses a second active row.
7. A declaration idle for `DECLARATION_IDLE_MIN` becomes `expired` with `close_reason = 'idle_timeout'`. A `ready` Journey not started by departure plus `READY_EXPIRY_MIN` becomes `expired` with `close_reason = 'not_started'`.
8. `START` on a 3-hour Journey creates exactly 2 Check-ins, due 60 and 120 minutes after `started_at`. On a 90-minute Journey it creates exactly 1, due at 45 minutes.
9. A Check-in not answered within `CHECKIN_REPLY_WINDOW_MIN` becomes `flagged` and produces exactly one Monitor alert, even if the job runs twice.
10. `OK` within the window sets `confirmed` and produces no Monitor alert. A late `OK` on a flagged Check-in sets `confirmed` and keeps `flag_alerted_at`.
11. At the effective arrival time the Traveller gets one arrival prompt. `YES` or `ARRIVED` sets `arrived`. `NO` produces one Monitor alert immediately. No reply for `ARRIVAL_ALERT_WAIT_MIN` produces exactly one Monitor alert.
12. Replaying an inbound text with the same provider SID changes nothing and sends nothing.
13. An inbound text from an unknown number is logged with a masked number and gets no reply.
14. Stopping the worker with a job due, then restarting it, runs that job exactly once.
15. When the gateway fails twice then succeeds, one message is delivered with `attempts = 3`. When it always fails, the row ends `failed` after `MAX_SEND_ATTEMPTS` and an error is logged.
16. No file imports `twilio`, and no code path sends a real SMS.
17. Each test in the plan carries a `protects / fails_when / no_claim` card (see `TESTING.md`).
18. No degradation of existing functionality.
19. With `NODE_ENV=production` and `DEV_TOOLS_ENABLED=true`, the app refuses to start. With `DEV_TOOLS_ENABLED=false`, every `/dev` and `/api/dev` route returns 404.
20. `kiri compose up -d` starts only `db` and `db-test`. `kiri compose --profile dev-tools up -d` also starts Mailpit, reachable on `127.0.0.1:8025`. Every published port binds to `127.0.0.1`.
21. Deleting `src/dev/`, `app/dev/` and `app/api/dev/` leaves `bun run typecheck`, `bun run lint` and `bun run test` green apart from the dev-tool tests.

## Testing plan

| Layer | What | Count |
|---|---|---|
| Unit | phone, parse-time, reply, schedule, declaration validation, transitions | about 40 |
| Integration | handleInbound, declaration, START, Check-ins, Arrival, outbox, durability, dev tools guard | about 23 |
| End to end | full Journey through the simulator | 1 |

## Rules for the implementing agent

1. Acceptance criteria are the `protects / fails_when / no_claim` profile of each test: the observable it protects, the wrong result it rejects, and what green does not prove. Never "make the tests pass".
2. Real code and real tests land in the same change. A placeholder, a stub assertion or a test deferred to a follow-up is not done.
3. Any change to a test, validator, CI step, timeout, tolerance, threshold, snapshot or suppression is reported on its own line in your summary with its justification, before any other result.
4. A reported command names the command and its observed result (exit status, counts, the failing line). A command you did not run is not reported. Never silence stderr in a command you cite.
5. Your report is a claim until the parent re-executes it. Say what you verified, what you reused and what you could not check.
6. Follow `CLAUDE.md`. If a doc and the code disagree, stop and say which one you believe.

## Rollback plan

Greenfield. Revert the pull request and drop the local databases. No shared data exists.

## Effort estimate

| Part | Estimate |
|---|---|
| Scaffold, Compose, config | 3 h |
| Schema, migrations, seed | 3 h |
| Domain functions and unit tests | 6 h |
| Transitions | 3 h |
| Gateway and outbox | 4 h |
| Inbound and declaration | 5 h |
| Jobs, START, Check-ins, Arrival, worker | 8 h |
| Simulator and end-to-end test | 3 h |
| Development tools and dev console | 5 h |
| Total | about 40 h, in 4 to 6 working days |

This is above the 1 to 3 day guideline for one issue. If it must be split: steps 1 to 5 as "Foundation and outbox", steps 6 to 8 as "Journey loop", step 9 as "Development tools".

## Files reference

| File | Change |
|---|---|
| `package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts` | new |
| `docker-compose.yml` | written: `db`, `db-test`, and profile-gated `mailpit` and `tunnel`. Pin image tags when scaffolding |
| `src/dev/**`, `app/dev/**`, `app/api/dev/**`, `docs/DEVTOOLS.md` | dev console and guard, per `DEVTOOLS.md` |
| `drizzle.config.ts`, `drizzle/` | new |
| `src/server/**`, `src/worker.ts` | new, layout in `BACKEND.md` |
| `scripts/seed.ts`, `scripts/sim.ts` | new |
| `app/layout.tsx`, `app/providers.tsx`, `app/page.tsx`, `app/api/health/route.ts` | new, per `FRONTEND.md` |
| `src/theme.ts`, `src/components/ui/surfaces.module.css` | copied from iCTRL |
| `tests/**` | new |

## Out of scope

Routes and Maps, Daylight Window, Risk Score, Approval, Incidents, Voice Confirmation, Fallbacks, Reports, web console, Better Auth, Mantine screens beyond the placeholder, bug-report footer, theme toggle, sending real email (only Mailpit infrastructure ships), Twilio gateway, inbound webhook and signature check, delivery status callbacks, per-Company credentials and the Settings page that holds them (`.gstack/spec-drafts/issue-5-service-credentials.md`), rest-stop Check-ins, Monitor acknowledgement and closing, Watchdog, Live Board.

## Child issues that follow

Watchdog and Degraded Mode is **done**: `src/watchdog.ts`, `bun run watchdog`, the
`heartbeat` and `outage` tables, and START failing closed on an open outage. Two
parts of it wait on other children, and both are recorded under "Known gaps" in
`docs/BACKEND.md`: Degraded Mode cannot text the Admins until Better Auth gives
an Admin an identity, and the per-Company messaging health check needs Twilio.

Twilio gateway and webhook is **done**: `TwilioGateway`, `createGateway`,
`POST /api/sms` and `POST /api/sms/status`, both signature-verified. Two things
it did not do: credentials are still environment variables rather than encrypted
per-Company rows (`docs/adr/0001`, the Settings page child), and a failed alert
still has no Fallback or Undelivered Alert behind it.

Delivery confirmation and the Undelivered Alert are **done**: the
`message.confirm` job, the `Mailer` port with its SMTP and logging
implementations, one SMS retry, and the Undelivered Alert email. The Fallback
list and the voice call that `SPEC.md` Reliability 2 places between the retry and
the Undelivered Alert are not built, so the escalation skips from the retry to
the operator.

Voice for Monitor alerts is **done**, which `SPEC.md:91` puts before the
Traveller's Voice Confirmation: `placeCall`, the `message_channel` column, the
`/api/voice/script` TwiML route, and the voice rung in the ladder.

The Traveller's Voice Confirmation is **done**: the `voice_called_at` claim, the
`checkin.voice.window` job (T2), the `<Gather>` script and the keypress route,
which confirms through the same function the inbound `OK` path uses.

Fallback lists are **done**: the `fallback` table, the per-person ladder in
`nextEscalation`, and the escalation reading a position directly so a list edited
mid-escalation cannot change which person a rung meant. Nothing manages the list
yet; that is the Settings page.

The Live Board's **data layer** is done and tested, with no HTTP surface on
purpose: the board lists where people are driving and the numbers to reach them,
so it must not be served before Better Auth and the role model exist.
`readLiveBoard` returns the rows and the health the banner needs; the staleness
and health rules are pure functions in `src/server/domain/live-board.ts`. What
remains for the Live Board is Better Auth, the role gate and the page.

Still to come: the Console, which is Better Auth, the role gate and the Live Board page; Service credentials and the Settings page, which also brings Fallback list management and per-Company encrypted Twilio credentials; the hourly per-Company messaging health check, which cannot be tested until those credentials exist; Routes and the Daylight Window; Risk Score and Approval; Incidents; Reports; the theme toggle and the Bug Report footer.

## Related

- `SPEC.md`, `GLOSSARY.md`, `docs/adr/0001` to `0009`
