# Waycheck

Journey management by SMS for people who travel by road. A Traveller declares a
Journey, checks in while driving, and the Monitor is alerted when a Check-in or
an Arrival is missed. No app to install: everything the Traveller touches is a
text message.

## Not yet safe for a real Traveller

`SMS_PROVIDER` defaults to `fake`, and sending for real takes an explicit
`SMS_PROVIDER=twilio` plus credentials. **Leave it as `fake`.** Use test phone
numbers only. Nothing yet shows a Monitor or an Admin what is happening, because
the console has not been built, so an Undelivered Alert is visible only in an
email and a log line. Do not point Waycheck at a real Twilio number, and do not
enrol a real Traveller, until the console lands.

## Documentation

Read in this order:

1. `GLOSSARY.md` for the vocabulary, which the code and the docs use exactly.
2. `SPEC.md` for product behaviour.
3. `docs/adr/` for the decisions already made.
4. `docs/BUILD-PLAN.md` for what is built, what remains, and in what order.
5. `CLAUDE.md` for the working rules, the safety invariants and the full command
   list, then the doc for the area you are touching: `docs/BACKEND.md`,
   `docs/DATABASE.md`, `docs/FRONTEND.md`, `docs/TESTING.md` or
   `docs/DEVTOOLS.md`.

## Running it locally

Postgres and the development tools run in Docker; the application processes run
with pnpm.

```bash
pnpm install
docker compose up -d db db-test   # Postgres for development and for the tests
cp .env.example .env              # works as shipped for local development
pnpm db:migrate
pnpm seed                         # a Company, a Monitor, a Traveller, a Fallback
pnpm dev                          # web
pnpm worker                       # job runner, in a second terminal
pnpm watchdog                     # detects a dead worker, in a third
```

With those running, `pnpm sim --from +14035550101 --body JOURNEY` simulates an
inbound text and the fake gateway prints every outbound message.

The three gates are `pnpm typecheck`, `pnpm lint` and `pnpm test`. CI runs all
three on every push, plus the coverage floor on `src/server/domain`.

## Licence

MIT. See `LICENSE` and `docs/adr/0005-mit-licence.md`.
