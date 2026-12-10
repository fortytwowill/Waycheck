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
**Built**: C2 acknowledge and close, C3's Settings page and sealed credentials, C5, S1 and S3's SMS approval flow.
`bun run seed` bootstraps the organization and two sign-in identities.

Still open: C4, C3's gateway wiring, S2 (the gate; the fetch is built), S4 (numbered Routes; the Routes client is built), S5.

Finish plan. Each step lands with its own tests and green gates. The README and the public post keep their "not ready for real travellers" warning until steps 1 to 5 are done.

1. **S3 verify.** Test the Approver's YES/NO reply, the Console approval card and the no-answer ladder end to end. S2 and S4 both route through Approval, so nothing else builds on it until it is verified.
2. **C4 messaging health check.** Hourly per-Company job via `boss.schedule`, a pure verdict function, a stored health flag per Company, START refused while the flag is failing (`startRefusedDegraded`), the red banner on the Live Board, and the Admin email. Depends on C3 credentials, which are built.
3. **S4 numbered Routes.** Ask for Routes at declaration: `computeRoutes` returning alternatives, a numbered reply, the chosen Route stored, and its polyline replacing the straight-line road corridor (`ROAD_EVENT_CORRIDOR_KM`). A Maps failure fails closed.
4. **S2 Daylight Window gate.** Declaration goes to Approval (via step 1) when the start or destination falls outside the window, START checks the projected arrival, and a failed sun lookup fails closed. Uses the sun times already fetched.
5. **S5 Incidents.** `INCIDENT` keyword and type reply in `reply.ts`, a paused state for Check-in and arrival timers (record the pause semantics in an ADR first), Monitor resolves with a mandatory note, then resume or close through `transitions.ts`.
6. **SPEC items not yet in this plan.** `STOP` (ends texts, tells the Monitor and Admin), `STATUS`, the company-editable Check-in Frequency table with risk tightening, and CSV report output. Each is its own child issue.

## Issue C2 — Monitor acknowledge and close — **Built**

Close with a written reason: `POST /api/console/journeys/:journeyId/close`,
role-gated, with the Live Board action.

Acknowledge: `POST /api/console/journeys/:journeyId/acknowledge`, role-gated
(Monitors and Admins). It is keyed by Journey, like close and add-time, because
the Live Board row is per Journey, and it acknowledges every flagged Check-in on
that Journey in one transaction. It moves each `flagged → acknowledged` through
`transitions.ts`, sets `acknowledged_at` once, and answers 200 on a repeat press
with `alreadyAcknowledged`. It answers 409 when nothing is flagged. The Journey
stays underway and the Traveller is not texted. The Live Board shows an amber
"Acknowledged" badge, and the row menu offers "Acknowledge (I am calling)" only
when the row has flagged Check-ins. A late OK still confirms an acknowledged
Check-in (`acknowledged → confirmed`). The timeline records the acknowledgement.

Not built: the SMS "reply ACK" path. v1 keeps acknowledge in the Console only.

The original spec, with what shipped:

- Live Board row: **Acknowledge** and **Close with a written reason**. Both
  are built; Acknowledge is journey-keyed, see above.
- Amber "Acknowledged" state on the board and in the flags column. The SMS
  "reply ACK" text is not built.
- Tests: acknowledge once and repeat presses are no-ops, and a 409 when nothing
  is flagged (`console-journeys`); close requires a note (`console-journeys`);
  `acknowledged → confirmed` is an allowed edge (`transitions`). The gate
  refuses an Approver and a visitor with no organization on all three routes
  (`console-journeys`). No test yet drives a late OK on an acknowledged Check-in
  end to end.

## Issue C3 — Settings page and per-Company credentials (ADR 0001) — **Partly built**

The Settings page ships with the Messaging credentials (Twilio) card, Email
(Resend), sources and watchdog sections, and Fallback list management (the
Contacts card), and Twilio credentials are sealed at rest. Not built: the gateway
does not read them yet, because `src/server/gateway/create-gateway.ts` still reads
`TWILIO_*` from the environment. The bullets below are the original spec; the
gateway bullet is the part still open.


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

## Issue S2 — Daylight Window (external, fail closed) — **Partly built**

Built: sunrise and sunset fetched for start and destination (`sunriseSunsetUrl` and `parseSun` in `src/server/sources/`), stored by the `sources.check` job, and shown in the risk evaluation lines. Not built: the gate. Nothing refuses a Journey or sends it to Approval when it falls outside the window, and START does not check it. Night travel is still scored from the Traveller's answer only.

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

## Issue S4 — Routes and Maps (ADR pending) — **Partly built**

Built: the Routes API client (`computeRoutes` and `parseRoute` in `src/server/sources/check.ts`) and the per-Company Google key (`google_maps_key_encrypted`). Not built: the numbered Route choice. `parseRoute` reads only `routes[0]`, the declaration flow never asks for a Route, and road events are matched against a straight line from start to destination.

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
