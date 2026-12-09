# Waycheck

Journey management by SMS for people who travel by road. A Traveller declares a
Journey, checks in while driving, and the Monitor is alerted when a Check-in or
an Arrival is missed. No app to install: everything the Traveller touches is a
text message.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## At a glance

- **SMS-first** — Travellers need only a phone that texts; no app, no login.
- **Journey lifecycle** — declare, approve, start, check in, arrive; escalations run themselves.
- **Risk Score** — answers are weighted to decide who approves a Journey.
- **Web console** — Live Board for Monitors and Admins, refreshed every 15 seconds.
- **No silent failure** — delivery tracking, retries, a separate Watchdog, and degraded-mode alerts.
- **Per-Company settings** — Twilio, Resend and Maps credentials are stored encrypted per Company, and texts are sent from each Company's own Twilio account.

## Screenshots

| Sign in — light | Sign in — dark |
|---|---|
| ![Waycheck sign-in page in light theme](docs/img/sign-in-light.png) | ![Waycheck sign-in page in dark theme](docs/img/sign-in.png) |

| Live Board | Reports |
|---|---|
| ![Live Board with three underway Journeys: one flagged Check-in, one acknowledged, and a red risk score above the threshold](docs/img/console-live-board.png) | ![Reports page with Journey totals and a per-Journey table](docs/img/console-reports.png) |

| Travellers |
|---|
| ![Travellers page with the invitation form and Traveller list](docs/img/console-travellers.png) |

## Not yet safe for a real Traveller

`SMS_PROVIDER` defaults to `fake`. Sending for real takes `SMS_PROVIDER=twilio`, `WAYCHECK_CREDENTIALS_KEY`, `PUBLIC_BASE_URL`, `MAPS_PROVIDER=google`, and the Twilio credentials each Company saves in Settings. **Leave it as `fake`.** Use test phone numbers only.

Do not point Waycheck at a real Twilio number, and do not enrol a real Traveller, until one tour against a real Twilio number has checked the paths that talk to Twilio: the per-Company gateway, the messaging health check and the webhook signature checks. Those paths are tested only up to the SDK call. The Approver's reply path is verified end to end. Monitor acknowledge is in now (Live Board, `POST /api/console/journeys/:journeyId/acknowledge`). See `docs/BUILD-PLAN-CONSOLE.md` for the status of each issue.

The Console otherwise exists: magic-link sign-in (`/sign-in`) and, for Monitors
and Admins, the **Live Board** at `/console/live-board` — every Journey underway
with its Check-ins, refreshed every 15 seconds, with staleness and
worker-health banners — plus **Reports**, **Settings** (per-Company email,
source and watchdog credentials) and **Travellers** enrolment management, with
Monitor journey close, arrival extension and risk review from the board. When
an extension raises the Risk Score above the threshold, an Approver is asked by
SMS.

`bun run seed` creates two sign-in identities waiting for their first magic
link (`owner@example.com` = Admin, `monitor@example.com` = Monitor); locally
the link lands in Mailpit (`bun run dev:tools`, inbox `127.0.0.1:8025`).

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
with Bun.

```bash
bun install
kiri compose up -d db db-test     # Postgres for development and for the tests (Kiri, not Docker)
cp .env.example .env              # works as shipped for local development
bun run db:migrate
bun run seed                      # a Company, a Monitor, a Traveller, a Fallback
bun run dev                       # web
bun run worker                    # job runner, in a second terminal
bun run watchdog                  # detects a dead worker, in a third
```

With those running, `bun run sim --from +14035550101 --body JOURNEY` simulates an
inbound text and the fake gateway prints every outbound message.

The three gates are `bun run typecheck`, `bun run lint` and `bun run test`. CI runs all
three on every push, plus the coverage floor on `src/server/domain`.

## Licence

MIT. See `LICENSE` and `docs/adr/0005-mit-licence.md`.
