# Waycheck project instructions

Journey management by SMS for people who travel by road. A Traveller declares a Journey, checks in while driving, and the Monitor is alerted when a Check-in or Arrival is missed.

## Status

Design is done. No code exists yet. The first build is the thin slice in `docs/BUILD-PLAN.md`.

**The slice is not safe for real travellers.** It has no Watchdog, no Voice Confirmation and no Live Board. Use test phone numbers only. Never point it at a real Twilio number until those child issues land.

## Read order

1. `GLOSSARY.md`: the vocabulary. Use these terms exactly.
2. `SPEC.md`: product behaviour.
3. `docs/adr/`: decisions already made. Do not reverse one without asking.
4. `docs/BUILD-PLAN.md`: what to build now, in order, with checks.
5. The doc for the area you touch: `docs/BACKEND.md`, `docs/DATABASE.md`, `docs/FRONTEND.md`, `docs/TESTING.md`, `docs/DEVTOOLS.md`.

## Language

- Canadian English in code comments, docs, UI text and SMS text: colour, centre, licence (noun), travelling.
- Domain names follow the glossary. Identifiers: `traveller`, `monitor`, `journey`, `check_in`, `arrival`. Never use user, driver, employee, trip, ping, manager or contact point for these concepts.
- SMS and UI copy lives in one file per surface, `src/server/domain/messages.ts` for SMS. Never inline copy in handlers.

## Stack

TypeScript (strict), Next.js App Router, Postgres, Drizzle ORM with `postgres` driver, `pg-boss` for durable jobs, zod at every boundary, vitest, pnpm, Docker Compose. Later: Better Auth, Mantine v9, Twilio, Google Maps.

Process model: `web` (Next.js), `worker` (job runner), `db`. In development, web and worker run with pnpm and only the databases and tools run in Docker. The Watchdog is a fourth process, added by its own child issue. Development tools: Mailpit, a dev console, Drizzle Studio and a tunnel, all switchable off (`docs/DEVTOOLS.md`).

## Commands

These names are fixed. Create them in `package.json` exactly.

```bash
pnpm dev            # web
pnpm worker         # job runner
pnpm test           # vitest run
pnpm typecheck      # tsc --noEmit
pnpm lint           # eslint .
pnpm db:generate    # drizzle-kit generate
pnpm db:migrate     # drizzle-kit migrate
pnpm seed           # idempotent: Company, Monitor, Traveller
pnpm sim            # simulate an inbound SMS: pnpm sim --from +14035550101 --body START
pnpm dev:tools      # docker compose --profile dev-tools up -d (Mailpit)
pnpm db:studio      # drizzle-kit studio
```

Before saying work is done, run `pnpm typecheck`, `pnpm lint` and `pnpm test`, and report the observed result.

## Safety invariants

These protect the product promise that someone is watching. A change that weakens one needs an ADR.

1. **No silent failure.** A failed send, a failed job or a skipped step must leave a visible record: a `message_log` row with status `failed`, an error log line, or a thrown error. Never swallow.
2. **Every state change is atomic with its outgoing message.** A transition and the `message_log` row that announces it commit in one transaction (the outbox pattern in `docs/BACKEND.md`).
3. **Jobs are idempotent and state-checked.** A job re-reads the row, exits if the state moved on, and claims work with a conditional update. Running a job twice sends one message.
4. **One transition function per entity.** All Journey and Check-in state changes go through it. It rejects edges not in the tables in `docs/BACKEND.md`.
5. **No real SMS outside the Twilio gateway.** Dev and tests use `FakeGateway`.
6. **Time is injected.** Domain and job code take a `Clock`. Never call `Date.now()` or `new Date()` outside the clock module.
7. **Secrets come from the environment.** Validate at startup. Never log them. Log phone numbers masked to the last four digits.
8. **Unknown senders get no reply.** An inbound text from a number that is not an enrolled person is logged and ignored.
9. **Development tools never reach production.** All dev-only code lives in `src/dev/`, `app/dev/` and `app/api/dev/`, guarded by `assertDevTools()`. Nothing else imports it. Startup fails if `NODE_ENV=production` and `DEV_TOOLS_ENABLED=true`. See `docs/DEVTOOLS.md`.

## Code rules

- Immutable updates. Return new values, do not mutate inputs.
- Files 200 to 400 lines typical, 800 max. Functions under 50 lines. Nesting under 4 levels.
- Handle errors explicitly at each boundary. Validate external input with zod before use.
- Named constants for every threshold and delay, in `src/server/config.ts`. No magic numbers.
- No `console.log` in committed code. Use the logger in `src/server/log.ts`.
- Parameterised queries only, through Drizzle.

## Tests

Bug fix starts with a failing test that reproduces it. New behaviour starts with a failing test. Aim for 80% coverage on `src/server/domain`. Every test carries a card, see `docs/TESTING.md`.

## Git

- Commit messages: `<type>: <description>` with type feat, fix, refactor, docs, test, chore, perf or ci.
- Do not commit or push unless asked. A pull request summary covers the whole branch and includes a test plan.
- Licence: MIT.

## Out of scope for the slice

Routes and Maps, Daylight Window, Risk Score, Approval, Incidents, Voice Confirmation, Fallbacks, Reports, web console, Better Auth, bug-report footer, theme toggle, Twilio webhook and gateway, per-Company encrypted credentials. Do not start these. Each is a later child issue.

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. Route only to skills in the session's available-skills list; answer directly for quick questions or small scoped edits.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → invoke /investigate, unless one read-only check confirms the cause and a narrow fix (then fix it and run the focused test)
- QA/testing site behaviour → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Ship/deploy/PR → invoke /ship (merge + deploy: the user types /land-and-deploy)
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec
