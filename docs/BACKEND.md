# Backend

Read `DATABASE.md` first. Terms are in `GLOSSARY.md`.

## Process model

```
 Simulator (bun run sim)     Twilio webhook (POST /api/sms)
          \                         /
           v                       v
        handleInbound()  -- one function, the only entry for inbound text
              |
              v   (one DB transaction per inbound)
   transition journey/check_in  +  insert message_log (pending)
              |
              v
          Postgres  <------------------ worker (pg-boss)
              ^                              |
              |   message.send  -> MessageGateway.sendSms()
              |   checkin.* arrival.* ready.expire declaration.expire
```

- `web`: Next.js. It serves `GET /api/health`, the Twilio webhooks (`POST /api/sms`, `POST /api/sms/status`, `POST /api/voice/checkin` and `/api/voice/script`), a placeholder page and, only when development tools are enabled, the `/dev` console (`DEVTOOLS.md`). There is no Live Board page and no console page yet.
- `worker`: `src/worker.ts`, runs every job handler. Run at least two replicas in production so one crash does not stall alerts. It also writes the `heartbeat` row every `WORKER_HEARTBEAT_SEC` on a plain timer.
- `watchdog`: `src/watchdog.ts`, the fourth process. Started independently of the worker, because a supervisor that restarts both together loses the only witness to the worker's death. See "Watchdog" below.
- Web and worker share `src/server/**`. Nothing in `src/server` imports from `app/`.

## Layout

```
src/server/
  config.ts            zod-validated env + named constants
  clock.ts             Clock interface, SystemClock, FixedClock for tests; the one MS_PER_* and addMinutes
  log.ts               logger; masks phone numbers to last four digits
  deps.ts              everything a flow or a job reaches the outside world through
  web-context.ts       config, db, clock and logger for every route and page; no job queue behind it
  web-deps.ts          builds the Deps for the web process on top of web-context.ts
  web-response.ts      noStoreJson: every API answer is uncacheable
  outbox.ts            the outbox pair: queueText collects a pending row's send job, enqueueAll hands the jobs over after the commit
  tz-guard.ts          refuses to start when two processes disagree on an offset
  tracing.ts           env-gated OpenTelemetry spans (job, gateway, mailer, watchdog)
  error-reporting.ts   env-gated Sentry reporting (error log lines, request errors, worker and Watchdog crashes)
  db/
    schema.ts          Drizzle tables (see DATABASE.md)
    client.ts          postgres client factory
    repo/              one file per table: queries only, no business rules
      live-board.ts    the one read that crosses tables, for the Live Board
  domain/              pure functions, no I/O, 80%+ coverage
    phone.ts           E.164 normalise
    parse-time.ts      "HH:MM" in Company time zone
    reply.ts           reply classification
    declaration.ts     declaration steps and validation
    schedule.ts        Check-in schedule from duration
    transitions.ts     the only code that changes journey/check_in state
    messages.ts        every SMS string
    delivery.ts        provider statuses, and the next rung of the ladder
    voice.ts           the call's script and the URL the provider fetches it from
    health.ts          the Watchdog's verdict, as a pure function
    live-board.ts      the Live Board's staleness and health rules
    risk-score.ts      the Traveller's answers and their weights, summed
    risk-evaluation.ts one Traveller's answers beside what the sources said
    source-check.ts    the stored source-check shape, and the geometry and daylight rules
    result.ts          a validation outcome that carries its reason
    tz.ts              the offset a runtime computes, and the probe that compares two
  gateway/
    message-gateway.ts interface
    fake-gateway.ts    in-memory, prints to the logger
    create-gateway.ts  picks fake or Twilio from SMS_PROVIDER
    twilio-gateway.ts  the only code that sends a real text or places a call
    twilio-signature.ts the trust boundary for both Twilio webhooks
    twilio-webhook.ts  what all four Twilio routes do first: provider gate, form, signature
  inbound/
    handle-inbound.ts
    flow-context.ts    what both flows are handed, and the outbox helpers
    declaration-flow.ts the declaring and ready steps
    journey-flow.ts    the underway steps: Check-in, Arrival, cancel
  jobs/
    boss.ts            pg-boss setup
    queues.ts          queue names and payload schemas (zod)
    registry.ts        the one place a handler is bound to its queue
    job-guards.ts      what every timer job asks first: the row exists, the state has not moved on
    handlers/          one file per job
  mail/
    mailer.ts          interface; the seam an Undelivered Alert leaves by
    create-mailer.ts   SMTP when a host is set, otherwise the logger
    log-mailer.ts      writes the mail at warn; what tests record with
    smtp-mailer.ts     nodemailer; Mailpit in development
  watchdog/
    cycle.ts           one Watchdog pass: measure, judge, raise or clear
    send-direct.ts     a Watchdog text, outside the outbox and the queue
  sources/
    probes.ts          the Settings "Test" button's reads of each outside service
    http.ts            one timed fetch, the JSON readers and the request URLs both source modules share
    check.ts           the source check a declared Journey gets, stored for audit
src/worker.ts          worker entry
src/watchdog.ts        Watchdog entry, started apart from the worker
scripts/seed.ts  scripts/sim.ts
app/                   Next.js
```

## Inbound handling

```ts
type InboundText = { to: string; from: string; body: string; providerSid: string };
type InboundResult = { handled: boolean; reason?: 'unknown_sender' | 'duplicate' };
function handleInbound(deps: Deps, msg: InboundText): Promise<InboundResult>;
```

Steps, in one transaction:

1. Look up the Company by `to` (`company.sms_number`), then the person by `from`. Unknown company or person: log at info with masked number, return `unknown_sender`, send nothing.
2. Insert the inbound `message_log` row. A unique violation on `provider_sid` returns `duplicate`.
3. Classify the reply (below) and run the matching transition for the person's role and current state.
4. Insert any outbound `message_log` rows as `pending`, with dedupe keys.
5. Commit, then enqueue a `message.send` job per pending row.

Monitor texts are logged and ignored in the slice. The Monitor acknowledges and closes in the console child issue.

## Reply classification

Normalise first: trim, uppercase, strip punctuation and emoji variation selectors.

| Class | Matches |
|---|---|
| `JOURNEY` | `JOURNEY` |
| `CANCEL` | `CANCEL` |
| `START` | `START` |
| `OK` | `OK`, `OKAY`, `K`, `👍` |
| `YES` | `YES`, `Y` |
| `NO` | `NO`, `N` |
| `ARRIVED` | `ARRIVED` |
| `TEXT` | anything else (used as a free answer during declaration) |

During declaration, the answer is read for the current step and class matching is skipped, except `CANCEL`.

## Journey state machine

`transitions.ts` is the only code that writes `journey.state`. Edges not listed are rejected with an error.

| From | To | Trigger | Side effects |
|---|---|---|---|
| none | `declaring` | Traveller texts `JOURNEY`, consent `granted`, no active Journey | create row at step `start_point`; ask question 1; schedule `declaration.expire` |
| `declaring` | `declaring` | valid answer | advance step; reset `bad_input_count`; schedule `declaration.expire` |
| `declaring` | `declaring` | invalid answer, count below `MAX_BAD_INPUT` | increment count; repeat question with hint |
| `declaring` | `cancelled` | invalid answer reaches `MAX_BAD_INPUT` | `close_reason` `bad_input`; send cancel message |
| `declaring` | `cancelled` | hands-free answer `NO` | `close_reason` `no_hands_free`; send block message |
| `declaring` | `cancelled` | `CANCEL` | `close_reason` `traveller_cancelled` |
| `declaring` | `expired` | `declaration.expire` finds idle past `DECLARATION_IDLE_MIN` | `close_reason` `idle_timeout` |
| `declaring` | `cancelled` | `routes.offer` finds no Route that fits, or Google Maps gives none | `close_reason` `no_routes`; send `journey_cancelled` |
| `declaring` | `ready` | hands-free answer `YES` | send summary; schedule `ready.expire` at departure + `READY_EXPIRY_MIN` |
| `ready` | `cancelled` | `CANCEL` | `close_reason` `traveller_cancelled` |
| `ready` | `cancelled` | a departure Approval is denied, by an Approver or by timeout | `close_reason` `approval_denied`; text the Traveller `departure_denied`. The Monitor is not texted |
| `ready` | `expired` | `ready.expire` | `close_reason` `not_started` |
| `ready` | `underway` | `START` | set `started_at`; create Check-ins; schedule `checkin.prompt` jobs and `arrival.prompt`; send start confirmation |
| `underway` | `arrived` | `ARRIVED`, or `YES` after arrival prompt | set `arrived_at`, `close_reason` `arrived`; send thanks; text the Journey's Monitor `monitor_arrival_notice`; withdraw a pending Approval |
| `underway` | `arrived` | Monitor closes from the Console (`POST /api/console/journeys/:id/close`, note required) | set `arrived_at`, `close_reason` `monitor_closed`, `closed_by_user_id`, `close_note`; send `journey_closed_by_monitor`; withdraw a pending Approval |

An **Arrival Extension** (`POST /api/console/journeys/:id/extension`: new time `HH:MM` and a written reason) applies at once: it sets `arrival_extended_to`, bumps `extension_count`, re-scores the Journey with its new length, clears `arrival_prompt_sent_at` and `arrival_alert_sent_at`, adds the Check-ins the longer Journey needs (numbered after the existing ones, every `total` rewritten), texts the Traveller `arrival_extended` and arms a fresh `arrival.prompt`. Arrival-round keys use `arrivalRoundKey`: round 0 keeps the original key, later rounds add `:x<n>`. When the new score is above `RISK_SCORE_THRESHOLD_DEFAULT` and higher than before, an `approval` opens and the top Approver gets `approval_request` by text; YES or NO decides it, silence for `APPROVAL_TIMEOUT_MIN` asks the next, and nobody left denies it. The extension stands in every case; a denial alerts the Monitor (`monitor_alert_extension_denied`) to call. Only Admins, owners and Monitors may close or extend; Approvers read.

`NO` after the arrival prompt does not change state. It queues the Monitor alert `monitor_alert_not_arrived` and tells the Traveller the Monitor will call.

## Check-in state machine

| From | To | Trigger |
|---|---|---|
| `scheduled` | `prompted` | `checkin.prompt` runs at `due_at` and the Journey is `underway` |
| `prompted` | `confirmed` | Traveller replies `OK`, **or** presses 1 on the Voice Confirmation |
| `prompted` | `flagged` | `checkin.voice.window` runs after `VOICE_REPLY_WINDOW_MIN` with neither a reply nor a keypress |
| `flagged` | `acknowledged` | Monitor presses Acknowledge in the Console (`POST /api/console/journeys/:id/acknowledge`: every flagged Check-in on the Journey, in one transaction). `acknowledged_at` is set once; the Journey stays underway |
| `flagged` | `confirmed` | Traveller replies `OK` late. `flag_alerted_at` stays set as the record |
| `acknowledged` | `confirmed` | Traveller replies `OK` late. `acknowledged_at` stays set as the record |
| `scheduled` | `skipped` | Monitor resumes an Incident (`resolveIncidentByMonitor`): a Check-in that came due during the Incident is not prompted |
| `prompted` | `skipped` | Monitor resumes an Incident while the Check-in still waits for a reply |

The ladder is `SPEC.md` "Escalation ladders": prompt, T1, call, T2, Monitor.
A Check-in waiting for a keypress is **still `prompted`**; the call is recorded
by `voice_called_at`, a flag rather than a state, so this table and invariant 4
are untouched. `claimVoiceCall` is the conditional update that makes one call
however many times `checkin.window` runs.

An unclear reply while `prompted` gets one re-prompt (`reprompted` becomes true). A second unclear reply is ignored and counts as no reply.

An `OK` answers the `prompted` Check-in when one is open, because that is the message the Traveller was just sent; otherwise the oldest `flagged` or `acknowledged` Check-in takes the late answer. With neither, the reply gets "No Check-in is due right now."

## Message delivery state machine

`message_log.status`, the outbox. `MESSAGE_EDGES` in `transitions.ts` is this
table, and every conditional update in `db/repo/message-log.ts` takes its
`where` from it (`messageStatusesInto`), so a write can only move a row along an
edge listed here.

| From | To | Trigger |
|---|---|---|
| none | `pending` | a state change queues a text in the same transaction (`insertOutbound`) |
| none | `sending` | the Watchdog sends directly, claiming the row as it inserts it (`insertDirectSend`) |
| none | `received` | an inbound text (`insertInbound`). Never moves again |
| `pending` | `sending` | `message.send` claims the row and counts the attempt (`claimForSending`) |
| `pending` | `sent` | a gateway call that outlived its claim still went out. Recording it stops the retry sending the text twice |
| `sending` | `pending` | the attempt failed below `MAX_SEND_ATTEMPTS` (`releaseForRetry`), or `message.sweep` recovers a claim older than `SEND_CLAIM_TIMEOUT_MIN` |
| `sending` | `sent` | the gateway accepted the message (`markSent`) |
| `sending` | `failed` | the last attempt failed (`markFailed`). Terminal, with an error log (invariant 1) |
| `sent` | `delivered`, `undelivered`, `failed` | a delivery receipt; `undelivered` also when `message.confirm` finds no receipt within `DELIVERY_WAIT_MIN` |

`delivered`, `undelivered`, `failed` and `received` have no edge out, which is
what makes a late or replayed receipt harmless.

**`sending` is a claim, and `attempts` is its token.** The sweep can recover the
claim of a gateway call that is merely slow and hand the row to another worker,
whose claim bumps `attempts`. `releaseForRetry` and `markFailed` therefore match
only `status = 'sending' and attempts = <the caller's claim>`: a stale worker's
release or give-up updates nothing and logs a warning instead of reopening a row
another worker already sent. `markSent` is the exception on purpose: a text that
went out is recorded from `pending` too, but never over a row another worker or
a receipt already settled.

## Consent

`person.consent`, whether Waycheck may watch this person. `CONSENT_EDGES` in
`transitions.ts`.

| From | To | Trigger |
|---|---|---|
| none | `granted` | an Admin approves an Enrolment and the person row is created |
| `pending` | `granted` | an approved Enrolment reuses a row that never consented |
| `granted` | `granted` | an approved Monitor or Approver Enrolment reuses an unlisted contact's row |
| `revoked` | `granted` | a removed Traveller is re-enrolled. The row is reused because their past Journeys point at it |
| `granted` | `revoked` | an Admin removes a Traveller with no Journey in progress. Conditional on consent still being `granted` |

## Check-in schedule

`schedule.ts`, pure function:

```ts
function checkInDueTimes(start: Date, arrival: Date): readonly Date[];
```

Duration is `expected_arrival - planned_departure` as declared. A late `START` keeps the same duration, so the effective arrival is `started_at + duration`.

| Duration | Due times |
|---|---|
| under 2 hours | one, at the midpoint |
| 2 hours up to and including 6 hours | every 60 minutes after start while strictly before arrival |
| over 6 hours | same as above in the slice. The rest-stop Check-in every 4 hours is a later issue |

Worked examples: 90 min gives [+45]. 3 h gives [+60, +120]. 2 h gives [+60]. 7 h gives [+60 ... +360].

## Declaration

Triggered by `JOURNEY`. Idle text from a person with no Journey: "Text JOURNEY to declare a Journey." Questions, in order:

| Step | Question | Validation |
|---|---|---|
| `start_point` | Where are you starting from? | 2 to 100 characters |
| `destination` | Where are you going? | 2 to 100 characters |
| `departure` | What time are you leaving today? For example 14:30 or 3pm. | `HH:MM`, `HHMM`, `3pm`, `3 pm`, `3:00 pm`, case ignored; Company time zone, today, not more than `DEPARTURE_PAST_TOLERANCE_MIN` in the past. A bare hour such as `3` is refused as ambiguous |
| `route` | no typed question: the numbered Routes come from `routes.offer` and are texted as one list. Reply with the number of the Route you will take | a number that is one of the listed Routes. The expected arrival is the departure plus that Route's Estimated Duration: its driving time plus 10 minutes of Break Allowance per driving hour |
| `hours_slept` | How many hours did you sleep last night? Reply with a number, for example 7. | a number 0 to 24, optionally followed by `h`, `hr`, `hrs`, `hour` or `hours`; a comma or a point for the decimal |
| `physical_condition` | How do you feel physically? Reply with a number. 1 well rested, 2 tired, 3 unwell. | one integer 1 to 3 |
| `mental_condition` | How do you feel mentally? Reply with a number. 1 calm and focused, 2 a little stressed, 3 very stressed. | one integer 1 to 3 |
| `weather` | How is the weather along your route, at its worst? Check the forecast if you can. Reply with a number: 1 clear, 2 rain, 3 snow, 4 fog or smoke, 5 ice or freezing rain, 6 strong wind, 7 other (reply 7 and a few words). | one integer 1 to 7; after 7, at least 2 characters of words, kept to 120 |
| `road_conditions` | How are the roads along your route, at their worst? Check 511 or DriveBC if you can. Reply with a number: 1 dry, 2 wet, 3 snow or slush, 4 icy, 5 closure or construction, 6 other (reply 6 and a few words). | one integer 1 to 6; after 6, at least 2 characters of words, kept to 120 |
| `night_travel` | Will any part of your Journey be in the dark, before sunrise or after sunset? Check today's sunrise and sunset if you are not sure. Reply YES, NO or UNSURE. | `YES`, `NO` or `UNSURE` |
| `phone_coverage` | Will you have phone coverage for the whole Journey? Reply YES, NO or UNSURE. | `YES`, `NO` or `UNSURE` (also `not sure`, `maybe`, `don't know`, `idk`) |
| `hands_free` | Will you use a hands-free (Bluetooth) device while driving? Reply YES or NO. | `YES` or `NO` |

Invalid answer: repeat the question with the hint in the Validation column, up to `MAX_BAD_INPUT` times in a row.

### Risk Score questions

Seven answers feed the Risk Score, between `arrival` and `hands_free`: hours slept, physical condition, mental condition, `weather`, `road_conditions`, `night_travel`, `phone_coverage`. The Traveller is asked to check the forecast, 511 or DriveBC, and sunrise and sunset themselves, because the outside sources never score (`adr/0011-risk-score-from-traveller-answers.md`). The weather answer set is `adr/0008-declared-weather-answer-set.md`; `7 other` now takes a few words, stored in `journey.declared_weather_note` (the road answer's are in `declared_road_note`).

Each answer has its own weight, summed by `riskScore` in `src/server/domain/risk-score.ts`:

| Answer | Points |
|---|---|
| Sleep: 6 h or more / 4 h to under 6 h / under 4 h | 0 / 1 / 2 |
| Physical, mental: 1 / 2 / 3 | 0 / 1 / 2 |
| Weather: clear / rain, wind or other / snow, fog or smoke / ice | 0 / 1 / 2 / 3 |
| Roads: dry / wet or other / snow, slush, closure or construction / icy | 0 / 1 / 2 / 3 |
| Driving in the dark: no / yes or unsure | 0 / 1 |
| Phone coverage: yes / unsure / no | 0 / 1 / 2 |
| Declared Journey over `RISK_LONG_JOURNEY_HOURS` (4) | 1 |

The highest score is `RISK_SCORE_MAX` (16) and the default threshold `RISK_SCORE_THRESHOLD_DEFAULT` is 5: green 0 to 3, yellow 4 to 5, red above. `acceptAnswer` always asks the first step still unanswered (`firstUnansweredStep`), which is simply the next question in a normal run. A declaration begun before the road and night questions existed reaches its last answer without them, so it is asked those two, and nothing it already answered, instead of being scored with a hole in it.

A number is required rather than a word: a misspelling such as "claudy" would burn a `MAX_BAD_INPUT` strike and can cancel the Journey. One answer only.

## Jobs

Library: `pg-boss`. Verify its current API with `bunx ctx7@latest docs` when installing. Payloads hold ids only, validated with zod in `queues.ts`.

| Queue | Scheduled when | Handler does |
|---|---|---|
| `message.send` | outbound row inserted | send `pending` row through the gateway; set `sent` and `provider_sid`; on error increment `attempts`, rethrow so pg-boss retries; after `MAX_SEND_ATTEMPTS` set `failed` and log an error |
| `message.sweep` | every minute (cron) | enqueue `message.send` for `pending` rows older than one minute |
| `message.confirm` | a tracked purpose's send succeeds, plus `DELIVERY_WAIT_MIN`. A `checkin_prompt` escalates by enqueuing `checkin.window` at once, bringing the Voice Confirmation forward rather than climbing the alert ladder (`SPEC.md` Reliability 2); it is never retried by SMS and never raises an Undelivered Alert, because the Check-in ladder already ends in a Monitor alert | `SPEC.md` Reliability 1 and 2. `delivered`: nothing. Still `pending` or `sending`: nothing, because the send path still owns it and the next successful send arms its own timer. Still `sent`: mark `undelivered` with the reason, then escalate. Already `undelivered` or `failed`: escalate. Escalating climbs the ladder in `SPEC.md` Reliability 2, read from the dedupe key by `nextEscalation`: for each person, one SMS retry (`:retry`), then a voice call (`:retry:voice`, a row with `channel` `voice`); then the next Fallback (`:f1`, `:f2`, …), who gets the same three channels; then the Undelivered Alert once every person and channel has failed. Each rung is a new row, so the attempt that failed stays as the record of it |
| `declaration.expire` | each declaring inbound | if Journey is `declaring` and idle past `DECLARATION_IDLE_MIN`, expire it |
| `ready.expire` | Journey becomes `ready` | if still `ready` past departure + `READY_EXPIRY_MIN`, expire it |
| `checkin.prompt` | at `due_at` | if Journey `underway` and Check-in `scheduled`: mark `prompted`, queue prompt, schedule `checkin.window` |
| `checkin.window` | prompt time + `CHECKIN_REPLY_WINDOW_MIN` (T1) | if Check-in still `prompted`: claim `voice_called_at`, queue the Voice Confirmation as a `voice` row, schedule `checkin.voice.window`. The Monitor is **not** alerted here |
| `checkin.voice.window` | the call + `VOICE_REPLY_WINDOW_MIN` (T2) | if Check-in still `prompted`: mark `flagged`, queue Monitor alert. The last rung of the Check-in ladder |
| `arrival.prompt` | effective arrival time (`dueArrival`: the latest Arrival Extension, else `started_at` plus the declared duration) | if `underway`, `arrival_prompt_sent_at` null and now is not before the due time: set it, queue prompt, schedule `arrival.alert`. The claim also requires `extension_count` unchanged, so an extension committed meanwhile makes it fail |
| `arrival.alert` | prompt time + `ARRIVAL_ALERT_WAIT_MIN` | if `underway`, `arrival_alert_sent_at` null and the prompt has waited its full time: set it, queue Monitor alert. Same `extension_count` condition |
| `approval.timeout` | `askApprover` time + `APPROVAL_TIMEOUT_MIN` | if the Approval is still `pending` and still asking that position: ask the next Approver on the list, or deny it with cause `timeout` when nobody is left. A Journey no longer `underway` withdraws an extension Approval; a departure Approval is withdrawn once the Journey is no longer `ready` |
| `sources.check` | Journey becomes `ready` | asks Google (geocoding and current weather at both ends), sunrise-sunset.org and each configured Road Conditions feed, along the Route the Traveller chose, then stores what they said in `source_check` for audit. Never changes the Risk Score. A source that fails is recorded as failed, so the job completes; it throws only when the Journey does not exist, has no declaration or has no chosen Route. A saved key that cannot be opened is recorded with "The saved key could not be opened on this server." |
| `routes.offer` | the declaration reaches step `route` (queued after the departure answer) | asks Google Maps for up to three driving Routes (`MAPS_PROVIDER`), keeps those that fit (at most `MAX_JOURNEY_HOURS`, arriving on the departure's day in the Company's zone), stores them as `route_offer` and texts the numbered list. If none fits, or the lookup fails, cancels the Journey with `close_reason` `no_routes` and texts why. It does not retry |
| `messaging.check` | hourly (`MESSAGING_CHECK_CRON`), and once for a Company when its Settings are saved | probes the Company's Twilio account and sending number, stores the verdict in `messaging_health`, and emails the Company's Admins when messaging goes down or comes back. A failing verdict refuses START |

Rules for every handler:

- Re-read the row. If the state moved on, return without error.
- Claim work with a conditional update, for example `UPDATE check_in SET state='prompted' WHERE id=$1 AND state='scheduled' RETURNING *`. No row returned means someone else did it.
- Change state and insert the outgoing `message_log` row in one transaction. Send only through `message.send`. This outbox keeps a crash between "state changed" and "text sent" from losing the alert.
- Cancelling a job after a reply is an optimisation. Correctness comes from the state check.
- Use pg-boss retries with backoff. Do not write your own retry loop.

## Message gateway

```ts
interface MessageGateway {
  sendSms(input: { from: string; to: string; body: string }): Promise<{ providerSid: string }>;
}
```

- `FakeGateway` returns a synthetic SID, records the message in memory for tests, and logs it. It can be told to fail a number of times, so tests exercise retry. Its SID carries a random run id, because `provider_sid` is uniquely indexed and a counter that restarts at 1 collides with rows an earlier run left behind.
- `placeCall` is the channel switch. The provider fetches the words from `/api/voice/script` when the call connects, so the row's id travels in the URL rather than its body. `message.send` places a call instead of a text when the row's `channel` is `voice`.
- `TwilioGateway` sends for real. `src/server/gateway/twilio-gateway.ts` and `src/server/gateway/twilio-signature.ts` are the only files permitted to import `twilio`; the eslint ban holds everywhere else (invariant 5).
- `createGateway(config, log, db)` chooses. It returns `FakeGateway` unless `SMS_PROVIDER=twilio`, whatever `NODE_ENV` says, so sending for real is an explicit act. Each text is sent with its own Company's Twilio credentials from Settings. `config.ts` refuses to start a `twilio` process without `WAYCHECK_CREDENTIALS_KEY`, `PUBLIC_BASE_URL` and `MAPS_PROVIDER=google`.

### Webhooks

Both answer 404 unless `SMS_PROVIDER=twilio`, and both verify
`X-Twilio-Signature` before reading anything from the body. Twilio signs the URL
it was configured with, which behind a tunnel or a proxy is not the URL the
process sees, so the check uses `PUBLIC_BASE_URL`.

| Route | What it does |
|---|---|
| `POST /api/sms` | the only way a real text enters Waycheck. Verifies the signature, validates the fields with zod, then hands off to `handleInbound`, which owns the unknown sender, the duplicate SID, the transaction and the jobs. Answers 204 with no body: Waycheck replies through the outbox, never with TwiML |
| `POST /api/voice/checkin` | the keypress on a Voice Confirmation. Pressing `1` confirms through `confirmAwaitingCheckIn`, the same function the inbound `OK` path uses, so the two ways of answering a Check-in cannot drift apart. The Journey comes from the `message_log` row the call was placed for, so the digits are the only thing the caller supplies. Any other key, or none, confirms nothing and leaves T2 to decide |
| `GET` or `POST /api/voice/script` | what the provider speaks when a call connects. A `checkin_voice_prompt` row gets the `<Gather>` script; anything else gets the alert spoken twice. The words come from the `message_log` row the `messageId` names, never from the query string, so the URL cannot be edited into making Waycheck say something else. `escapeXml` guards the document, because an alert carries a Traveller's own words |
| `POST /api/sms/status` | delivery receipts for **both** channels. Twilio posts a message receipt (`MessageSid`, `MessageStatus`) and a call receipt (`CallSid`, `CallStatus`) to the same URL, so the route accepts either shape and maps each with its own table: a call's `completed` is `delivered`, `busy` and `no-answer` are `undelivered`. The two tables are kept apart because `completed` and `queued` mean different things in each. `src/server/domain/delivery.ts` maps Twilio's status onto `message_status`; an unrecognised status is logged and ignored rather than guessed at. A terminal row never moves, because receipts can arrive out of order and a late `sent` must not erase a `delivered` |

The web process never sends. `webDeps()` hands `handleInbound` a `FakeGateway`
on purpose: an inbound text commits a `message_log` row and the `message.send`
job in the worker is what reaches a phone. A web process that could send would
be a second path to a Traveller with no outbox behind it.

## SMS copy and purposes

All strings are functions in `messages.ts`. Message `purpose` values:
`declaration_question`, `declaration_hint`, `declaration_summary`, `declaration_blocked`, `journey_cancelled`, `journey_expired`, `start_confirmation`, `start_refused_degraded`, `checkin_prompt`, `checkin_reprompt`, `checkin_none_due`, `checkin_voice_prompt` (a `voice` row, whose words come from `/api/voice/script` rather than its body), `arrival_prompt`, `arrival_thanks`, `monitor_will_call`, `monitor_alert_missed_checkin`, `monitor_alert_not_arrived`, `idle_help`, `monitor_arrival_notice`, `journey_closed_by_monitor`, `arrival_extended`, `approval_request`, `approval_reprompt`, `approval_answer_ack`, `monitor_extension_approved`, `monitor_alert_extension_denied` (the last is tracked like the other Monitor alerts).

Sent by the Watchdog, outside the outbox: `degraded_mode_traveller`,
`degraded_mode_monitor`, `monitoring_restored_traveller`,
`monitoring_restored_monitor`. The list is `WATCHDOG_PURPOSES` in
`src/server/db/repo/message-log.ts`, which the sweep's recovery path excludes.

Sent to someone with no `person` row yet, addressed by `message_log.to_phone`: `enrolment_invitation`. Sent on approval: `traveller_welcome` to a Traveller, `contact_welcome` to a Monitor or Approver.

## Enrolment

How a person becomes a Traveller, Monitor or Approver (`GLOSSARY.md`, "Enrolment"). `handleInbound` is unchanged: it already answers only an enrolled number whose `consent` is `granted`, so Enrolment is the thing that sets that column for a Traveller.

1. An Admin chooses Traveller, Monitor or Approver and enters a mobile number, an email, or both (`POST /api/console/travellers`). One `enrolment` row is written with the chosen `role` and only the SHA-256 of a random token. The link `/enrol/<token>` goes by text (an `enrolment_invitation` `message_log` row through the outbox) and by email (inline after the commit, through the Company's Resend key when saved, the operator transport otherwise: ADR 0010). A second invitation to the same number or email replaces the link, but only for the same role; a different role is refused until the first invitation is cancelled. A Monitor or Approver cannot be invited at an email that already has a non-Admin Console login.
2. The person opens the link, which needs no sign-in, and submits (`POST /api/enrol/:token`). A Traveller fills in details, an emergency contact and consent. A Monitor or Approver reads what the role asks of them and ticks consent and a required duties box, recorded as `duties_accepted_at`. The inviting Admin is emailed a link to the Travellers page.
3. An Admin approves or rejects (`POST /api/console/travellers/enrolments/:id`). Approving a Traveller creates the `person` (role `traveller`, consent `granted`, with the emergency contact) or re-grants a removed Traveller's row, queues the `traveller_welcome` text and emails the same instructions. Approving a Monitor or Approver creates or reuses their `person` (a number freed by an earlier removal is reusable), appends them to the bottom of the Monitor or Approver list (on an empty list they become the Monitor or Approver), gives them a Console login (`auth_user` and an `auth_member` at that role, in the same transaction, matched by lower-case email; an existing Admin membership is left as it is), queues the `contact_welcome` text and emails what the role involves. Rejection sends nothing.
4. An Admin can cancel an unanswered invitation (`DELETE .../enrolments/:id`), edit a Traveller (`PATCH /api/console/travellers/:personId`) or remove one (`DELETE`). Removal sets consent to `revoked` and keeps the row, because Journeys reference it; it is refused while the Traveller has a Journey in progress. Inviting the same number again re-enrols it. A Monitor or Approver is removed from their Settings list (`DELETE /api/console/contacts`), which also deletes their `auth_member` row at that role, so their Console access ends on their next request; an Admin membership is never deleted this way. There is no edit screen for a Monitor or Approver: remove and re-invite.

Links work for `ENROLMENT_LINK_TTL_DAYS` (7). Sending, approving, rejecting, cancelling and editing are Admin only; Monitors and Approvers get a read-only Travellers list (`GET /api/console/travellers` with no email addresses). The public form route needs no sign-in. The logic is in `src/server/console/enrolment.ts`; the state edges are `ENROLMENT_EDGES` in `src/server/domain/transitions.ts`.

Required wording (adjust only for length):

- Start confirmation: "Waycheck: Journey started. Check-ins at {times}. Reply OK to each. Reply ARRIVED when you arrive. Your Monitor is {name}, {phone}."
- Check-in prompt: "Waycheck check-in {n} of {total}: reply OK if you are safe."
- Arrival prompt: "Waycheck: Have you arrived at {destination}? Reply YES or NO."
- Missed Check-in alert to the Monitor: "Waycheck ALERT: {traveller} did not answer check-in {n} on their Journey from {start} to {destination}. Due {HH:MM}. Please call {traveller phone}."
- Not-arrived alert to the Monitor: "Waycheck ALERT: {traveller} has not confirmed arrival at {destination}. Expected {HH:MM}. Please call {traveller phone}."
- Degraded Mode to the Traveller, fixed by `SPEC.md` Reliability 4: "Waycheck monitoring is interrupted. Your Monitor has been told. Call {monitor phone} if you need help."

Times in texts use the Company time zone in 24-hour form.

## Watchdog

`src/watchdog.ts` runs `runWatchdogCycle` every `platform_setting.watchdog_interval_sec` seconds (15–300, default 60; the platform operator sets it in Settings, and the loop re-reads it after every cycle). The wait is a chain of `WATCHDOG_WAKE_POLL_SEC` (2 s) ticks, not one long timer: each tick claims `platform_setting.watchdog_check_requested_at`, and a claimed request runs a pass at once. Two things set that request: a Monitor pressing refresh on the Live Board (`POST /api/console/live-board`, which waits up to `WATCHDOG_CHECK_WAIT_SEC` for a new `watchdog` beat and answers `watchdogAnswered`; a refresh within `WATCHDOG_CHECK_MIN_GAP_SEC` of the last beat asks for nothing), and the operator saving an interval, so the new value applies within seconds. Only the Watchdog writes its own beat, so the board never reports an answer the Watchdog did not give. Each cycle that reaches the database writes the `heartbeat` row named `watchdog` before anything else can fail; the Live Board counts down from it. One cycle:

1. A trivial query must reach Postgres. If it does not, nothing can be recorded or sent, and the dead-man URL is deliberately left unpinged so the outside witness raises the alarm.
2. The `worker` heartbeat must be newer than `HEARTBEAT_STALE_SEC`.
3. No pg-boss job may be past its `start_after` by more than `JOB_OVERDUE_GRACE_MIN`. This reads `pgboss.job` directly: a Watchdog that asked the queue whether the queue was working would believe a stalled queue.

`src/server/domain/health.ts` turns those three measurements into a verdict, as a
pure function, so every branch is a unit test rather than a staged outage.

Unhealthy opens an `outage` row and texts the Traveller and the Monitor of every
Journey underway. Healthy closes any open row, texts both again, and pings the
dead-man URL. The dedupe key carries the outage id, so a long outage announces
itself once however many cycles run, and a second outage is a second
announcement.

The Watchdog never uses pg-boss and never uses the outbox: both are what it is
watching. It writes its `message_log` row and sends in one step
(`src/server/watchdog/send-direct.ts`), the row goes in before the send so a
Watchdog that dies mid-send still leaves a record, and the sweep skips these
purposes so the worker cannot re-send a Degraded Mode text after recovery.

While an outage is open, START is refused (`SPEC.md` Reliability 8). The Journey
stays `ready`, so START works as soon as monitoring is back.

## Config and constants

`config.ts` parses the environment with zod, fails at startup on a bad value, and exports:

| Constant | Default | Env override |
|---|---|---|
| `CHECKIN_REPLY_WINDOW_MIN` | 15 | yes |
| `ARRIVAL_ALERT_WAIT_MIN` | 45 | yes |
| `APPROVAL_TIMEOUT_MIN` | 15 | yes |
| `DECLARATION_IDLE_MIN` | 30 | yes |
| `READY_EXPIRY_MIN` | 60 | yes |
| `MAX_BAD_INPUT` | 3 | no |
| `MAX_SEND_ATTEMPTS` | 5 | no |
| `SEND_CLAIM_TIMEOUT_MIN` | 5 | yes |
| `MAX_JOURNEY_HOURS` | 14 | no |
| `DEPARTURE_PAST_TOLERANCE_MIN` | 15 | no |
| `DEV_TOOLS_ENABLED` | false | yes. Startup throws if true when `NODE_ENV=production` |
| `WORKER_HEARTBEAT_SEC` | 30 | yes |
| `HEARTBEAT_STALE_SEC` | 90 | yes. Three missed beats, not one |
| `JOB_OVERDUE_GRACE_MIN` | 5 | yes |
| `VOICE_REPLY_WINDOW_MIN` | 10 | yes. T2, the keypress window on the Voice Confirmation |
| `DEADMAN_URL` | unset | yes. The Watchdog warns at startup when it is unset |
| `SMS_PROVIDER` | `fake` | yes. `twilio` also requires `WAYCHECK_CREDENTIALS_KEY`, `PUBLIC_BASE_URL` and `MAPS_PROVIDER=google` |
| `WAYCHECK_CREDENTIALS_KEY` | unset | yes. Seals each Company's Twilio token. Credentials are saved per Company in Settings, not in the environment |
| `PUBLIC_BASE_URL` | unset | yes. Required for `twilio`: Twilio signs the URL it calls |
| `TWILIO_STATUS_CALLBACK_URL` | unset | yes. Without it a send never reaches `delivered` |
| `MAPS_PROVIDER` | `fake` | yes. `google` asks Google Maps for Routes with the Company's saved key. `twilio` requires `google` |
| `DELIVERY_WAIT_MIN` | 5 | yes. The delivery wait D in `SPEC.md` Reliability 1 |
| `SMTP_HOST` | unset | yes. Unset means `LogMailer`: email is written at `warn`, not sent |
| `SMTP_PORT` | 1025 | yes. The same value publishes the Mailpit container's SMTP port in `docker-compose.yml`; `MAILPIT_UI_PORT` (default 8025) publishes its inbox. Set both when another project already owns 1025 and 8025 |
| `SMTP_SECURE` | false | yes |
| `SMTP_USER`, `SMTP_PASSWORD` | unset | yes. Omitted together for Mailpit, which needs no login |
| `MAIL_FROM` | `waycheck@localhost` | yes |
| `OPERATOR_EMAIL` | unset | yes. Where an Undelivered Alert goes, and the address the platform operator signs in with. Needs a domain (`ops@example.com`, not `ops@localhost`): the sign-in form refuses the second, so a config that names it fails at startup. Unset is logged as an error, never silent |

## Errors and logging

- Throw typed errors (`InvalidTransitionError`, `ValidationError`). Never return `null` to mean failure.
- A job that cannot finish throws. pg-boss retries it and records the failure.
- Log with structured fields: `journeyId`, `checkInId`, `messageId`. Never log message bodies from Travellers at info level, and mask phone numbers.
- Health: `GET /api/health` returns 200 only if a trivial database query succeeds, and reports `heartbeatAgeSec` (null when the worker has never beaten) plus `heartbeatFresh` against `HEARTBEAT_STALE_SEC`. The endpoint reports; the Watchdog decides what to do about it.

## Known gaps in the slice

These are accepted only because the slice is test-only. Each has a child issue.

- A Journey keeps the Monitor it was declared with. Moving someone else to the top of the Monitor list changes the Monitor of Journeys declared afterwards, not of ones already underway: their alerts still go to the original Monitor first, then to everyone else on the list in order. There is no way yet to hand a live Journey to a new Monitor. (Console.)
- The hourly messaging health check (`messaging.check`, `src/server/jobs/handlers/messaging-check.ts`) runs on its schedule and on Settings save, and refuses START while it fails. It has only been run against `FakeGateway`: the Twilio probe has not been measured against a real account, so the README warning stays.
- Approval covers an extension that raises the Risk Score past the threshold, and a departure that needs it (Risk Score, phone coverage or the Daylight Window). An Arrival Extension past sunset does not yet raise Approval. An Approver has no Check-in or arrival alerts yet, so Reliability 2's "Monitor **or Approver** alert" is still half built. (Approver alerts; Daylight Window for extensions.)
- Inbound texts are linked to their Journey only from this change on; older `message_log` rows have a null `journey_id` and do not appear on a timeline. (No backfill planned.)
- `phone.ts` accepts `+1` North American Numbering Plan numbers only, a shortcut documented at `src/server/domain/phone.ts:9`. The first Company outside the NANP needs `libphonenumber-js` in its place. (First Company outside the NANP.)
