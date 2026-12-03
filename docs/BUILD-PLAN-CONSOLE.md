# Build plan: the Console and the safety features

Written 2026-11-07, after the Console's first slice landed. This file is the
sequenced plan for everything between "the Live Board exists" and the SPEC's
full promise. Each issue below is scoped to land in one working session with
its own tests, docs updates and green gates.

## Where things stand

Shipped: the thin slice, Watchdog and Degraded Mode, Twilio gateway and
webhooks, Voice Confirmation (Monitor and Traveller), Fallback lists, the
time-zone guard, the Live Board, **Console slice 1** — Better Auth (magic link,
organizations as Companies per ADR 0004), the role gate, and the Live Board
page with staleness and health banners — plus the Console issues below marked
**Built**: C2 close, C3, C5, S1 and S3's SMS approval flow. `bun run seed`
bootstraps the organization and two sign-in identities.

Still open, in priority order: C2 acknowledge, C4, S2, S4, S5.

## Issue C2 — Monitor acknowledge and close (acknowledge still open: highest safety value)

**Partly built.** Close with a written reason is in: `POST
/api/console/journeys/:journeyId/close`, role-gated, with the Live Board action.
Acknowledge is not built: no `/api/console/check-ins/:id/acknowledge` route, no
`flagged → acknowledged` edge in `transitions.ts`, and no amber state on the
board. Until it lands a flag can sit with nobody recorded as acting on it.

A Flagged Check-in stays flagged with nobody acting on it. Give the Monitor:

- On the Live Board row: **Acknowledge** (I am calling; still open) and **Close
  with a written reason** (mandatory textarea; built). Acknowledge will be the
  route `POST /api/console/check-ins/:id/acknowledge`, role-gated, writing through
  `transitions.ts` (new edge `flagged → acknowledged`). Close is the journey
  route above, writing through `transitions.ts`.
- An Acknowledged state on the board (amber) and the Monitor's SMS alert text
  gains "reply ACK to acknowledge" later — v1 keeps acknowledge in the Console
  only.
- Tests: acknowledge once (idempotent), close requires a reason, a traveller
  late-OK still confirms a flagged check-in, gate rejects `member` role.

## Issue C3 — Settings page and per-Company credentials (ADR 0001) — **Built**

The Settings page ships with the Messaging credentials (Twilio) card, Email
(Resend), sources and watchdog sections, and Fallback list management (the
Contacts card). The bullets below are the original spec.


- Admin-only page: Twilio (Account SID, Auth Token, sending number or
  Messaging Service SID) stored **encrypted at rest** (libsodium sealed box,
  key from env `WAYCHECK_CREDENTIALS_KEY`), never rendered after save
  (write-only field).
- Fallback list management (the ordered list today is seed-only).
- The gateway reads per-Company credentials; `SMS_PROVIDER=twilio` becomes
  the platform default switch while credentials stay per Company. Fail closed:
  a Company with no credentials cannot START (message exists already).
- Tests: round-trip encrypt/decrypt, no credential plaintext in any log or
  row read-back, START refused without credentials.

## Issue C4 — Messaging health check (SPEC Reliability 8) — **Not built**

No hourly per-Company job exists yet; the only health check is the worker
heartbeat in Watchdog.

- Hourly per-Company job: one cheap Twilio balance/number fetch with the
  stored credentials, timeout-bounded (the same 15 s bound the gateway uses).
- Failure: email the Admins (addresses arrive with C3's Admin identity or the
  operator email until then), red banner on the Live Board, START refused
  with "Journeys cannot start while messaging is down" — the fail-closed
  starter already exists behind an open outage; this adds its trigger.
- Tests: the pure verdict function, the fail-closed START, the recovery email.

## Issue S1 — Declaration questions and Risk Score (ADR 0008) — **Built**

The five questions, `risk-score.ts`, `journey.risk_score` and the Live Board
Risk column are in. Weather, Road Conditions and night travel each score one
point as unverified until S2 and the outside-source work wire them. Source
checks are in `domain/source-check.ts` and `sources/check.ts`, but they do not
yet supply the daylight input. The threshold is the constant
`RISK_SCORE_THRESHOLD_DEFAULT`, not yet configurable. The start confirmation
does not carry the score yet.

- Insert the five SPEC questions between `arrival` and `hands_free`: hours
  slept, physical condition, mental condition, Declared Weather (the 7-value
  enum from ADR 0008), phone coverage.
- `risk-score.ts` pure function: SPEC's points (2 for sleep under 4 hours),
  threshold from Company configuration (default 3), worst-of declared and
  fetched weather — fetched weather and Road Conditions fail closed to
  "hazard, unverified" until their sources exist.
- Journey row gains `risk_score`, `unverified_inputs`; texts gain the score in
  the start confirmation.
- Tests: every point rule, the fail-closed branches, threshold boundary.
- **Check-in frequency tightening above the threshold** comes with S2's
  Company configuration table, not here.

## Issue S2 — Daylight Window (external, fail closed) — **Not built**

No sunrise or sunset client exists in `src/`; night travel stays unverified.

- Sunrise/sunset for start and destination from a configurable open API
  (open-meteo has no key); client injected as a port, mocked in tests.
- Journey must fit inside the window; outside → the declaration names the
  rule and (once S3 lands) needs Approval. Until S3: outside-window and
  API-failure both fail closed — the Journey cannot be declared, with the
  reason texted.
- Tests: window math across the spring-forward boundary only (tzdata rule in
  docs/TESTING.md), the fail-closed branches, the port seam.

## Issue S3 — Approval — **Partly built**

Built: `src/server/approval-flow.ts` and `db/repo/approval.ts`. When an arrival
extension raises the Risk Score above the threshold, the Approver is texted
and a denial with cause `no_approver` is recorded. The Live Board's extend
dialog reports the pending approval.

Not verified: the Approver's YES/NO reply handling end to end, the Console
approval card, Fallback ladder on no-answer and auto-deny timeout. Check these
before relying on S3.

The original spec follows.


- Approver role exists in Better Auth members. SMS approval to the Approver
  with YES/NO, Console card, Fallback ladder on no-answer, auto-deny at the
  timeout, Traveller told and allowed to resubmit.
- Depends on S1 (risk above threshold) and S2 (outside window).

## Issue S4 — Routes and Maps (ADR pending) — **Not built**

No Google Maps client exists in `src/`.

- Google Maps Directions for numbered Routes with Estimated Duration
  (driving time + Break Allowance, default 10 min/hour) and Road Conditions
  from the regional source. Needs a Google key — Company-supplied per C3's
  pattern, so it lands after C3. Mock port for tests, fail closed on API
  failure (a Journey cannot be declared).

## Issue S5 — Incidents — **Not built**

- `INCIDENT` keyword, type picker by numbered reply, ladders pause, Monitor
  resolves with a mandatory note, Journey resumes or closes.

## Not planned yet

Reports are built (C5, `/console/reports` with the workbook download). Still
unplanned: theme toggle (the Console has a light/dark switch already, so check
before adding), PIN against sender spoofing, Road Conditions sources beyond the
mock — each needs its own issue after C4.
The Bug Report footer shipped with Console slice 1 (`POST /api/bug-reports`,
5 per IP per 10 minutes, stored in `bug_report` and emailed to the operator).
