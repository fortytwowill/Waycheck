# Backend

Read `DATABASE.md` first. Terms are in `GLOSSARY.md`.

## Process model

```
 Simulator (pnpm sim)        Twilio webhook (POST /api/sms)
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
  clock.ts             Clock interface, SystemClock, FixedClock for tests
  log.ts               logger; masks phone numbers to last four digits
  deps.ts              everything a flow or a job reaches the outside world through
  web-deps.ts          builds those Deps for the web process
  outbox.ts            the one outbox write: a pending row and its send job
  tz-guard.ts          refuses to start when two processes disagree on an offset
  tracing.ts           env-gated OpenTelemetry spans (job, gateway, mailer, watchdog)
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
    result.ts          a validation outcome that carries its reason
    tz.ts              the offset a runtime computes, and the probe that compares two
  gateway/
    message-gateway.ts interface
    fake-gateway.ts    in-memory, prints to the logger
    create-gateway.ts  picks fake or Twilio from SMS_PROVIDER
    twilio-gateway.ts  the only code that sends a real text or places a call
    twilio-signature.ts the trust boundary for both Twilio webhooks
  inbound/
    handle-inbound.ts
    flow-context.ts    what both flows are handed, and the outbox helpers
    declaration-flow.ts the declaring and ready steps
    journey-flow.ts    the underway steps: Check-in, Arrival, cancel
  jobs/
    boss.ts            pg-boss setup
    queues.ts          queue names and payload schemas (zod)
    registry.ts        the one place a handler is bound to its queue
    handlers/          one file per job
  mail/
    mailer.ts          interface; the seam an Undelivered Alert leaves by
    create-mailer.ts   SMTP when a host is set, otherwise the logger
    log-mailer.ts      writes the mail at warn; what tests record with
    smtp-mailer.ts     nodemailer; Mailpit in development
  watchdog/
    cycle.ts           one Watchdog pass: measure, judge, raise or clear
    send-direct.ts     a Watchdog text, outside the outbox and the queue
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
| `declaring` | `ready` | hands-free answer `YES` | send summary; schedule `ready.expire` at departure + `READY_EXPIRY_MIN` |
| `ready` | `cancelled` | `CANCEL` | `close_reason` `traveller_cancelled` |
| `ready` | `expired` | `ready.expire` | `close_reason` `not_started` |
| `ready` | `underway` | `START` | set `started_at`; create Check-ins; schedule `checkin.prompt` jobs and `arrival.prompt`; send start confirmation |
| `underway` | `arrived` | `ARRIVED`, or `YES` after arrival prompt | set `arrived_at`, `close_reason` `arrived`; send thanks |

`NO` after the arrival prompt does not change state. It queues the Monitor alert `monitor_alert_not_arrived` and tells the Traveller the Monitor will call.

## Check-in state machine

| From | To | Trigger |
|---|---|---|
| `scheduled` | `prompted` | `checkin.prompt` runs at `due_at` and the Journey is `underway` |
| `prompted` | `confirmed` | Traveller replies `OK`, **or** presses 1 on the Voice Confirmation |
| `prompted` | `flagged` | `checkin.voice.window` runs after `VOICE_REPLY_WINDOW_MIN` with neither a reply nor a keypress |
| `flagged` | `confirmed` | Traveller replies `OK` late. `flag_alerted_at` stays set as the record |

The ladder is `SPEC.md` "Escalation ladders": prompt, T1, call, T2, Monitor.
A Check-in waiting for a keypress is **still `prompted`**; the call is recorded
by `voice_called_at`, a flag rather than a state, so this table and invariant 4
are untouched. `claimVoiceCall` is the conditional update that makes one call
however many times `checkin.window` runs.

An unclear reply while `prompted` gets one re-prompt (`reprompted` becomes true). A second unclear reply is ignored and counts as no reply.

An `OK` with no Check-in `prompted` or `flagged` gets "No Check-in is due right now."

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
| `arrival` | What time do you expect to arrive? For example 18:00 or 6pm. It has to be later today. | Same forms as `departure`; later today in the Company time zone, after departure, duration at most `MAX_JOURNEY_HOURS`. Duration is measured between instants, so it stays correct across a daylight-saving change |
| `hands_free` | Will you use a hands-free (Bluetooth) device while driving? Reply YES or NO. | `YES` or `NO` |

Invalid answer: repeat the question with the hint in the Validation column, up to `MAX_BAD_INPUT` times in a row.

### Risk Score questions (not in the slice)

`SPEC.md` declares ten answers. The five that exist only to feed the Risk Score arrive with that issue, inserted in the `SPEC.md` order between `arrival` and `hands_free`: hours slept, physical condition, mental condition, `weather`, phone coverage. The slice asks the five above and nothing more.

The `weather` step is specified now because its answer set becomes a Postgres enum, and `DATABASE.md` makes adding a value a migration. See `adr/0008-declared-weather-answer-set.md`.

| Step | Question | Validation |
|---|---|---|
| `weather` | What is the weather like? Reply with a number. 1 clear, 2 rain, 3 snow, 4 fog or smoke, 5 ice or freezing rain, 6 strong wind, 7 other hazard. | one integer 1 to 7 |

A number is required rather than a word: a misspelling such as "claudy" would burn a `MAX_BAD_INPUT` strike and can cancel the Journey, and numbered replies already carry Route choice and the 1-to-3 condition answers. One answer only. Rain with wind is common, but both score the same single point, so multiple answers would add parsing for no effect on the Risk Score.

## Jobs

Library: `pg-boss`. Verify its current API with `npx ctx7@latest docs` when installing. Payloads hold ids only, validated with zod in `queues.ts`.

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
| `arrival.prompt` | effective arrival time | if `underway` and `arrival_prompt_sent_at` null: set it, queue prompt, schedule `arrival.alert` |
| `arrival.alert` | prompt time + `ARRIVAL_ALERT_WAIT_MIN` | if `underway` and `arrival_alert_sent_at` null: set it, queue Monitor alert |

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
- `createGateway(config, log)` chooses. It returns `FakeGateway` unless `SMS_PROVIDER=twilio`, whatever `NODE_ENV` says, so sending for real is an explicit act. `config.ts` refuses to start a `twilio` process without `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `PUBLIC_BASE_URL`.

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
`declaration_question`, `declaration_hint`, `declaration_summary`, `declaration_blocked`, `journey_cancelled`, `journey_expired`, `start_confirmation`, `start_refused_degraded`, `checkin_prompt`, `checkin_reprompt`, `checkin_none_due`, `checkin_voice_prompt` (a `voice` row, whose words come from `/api/voice/script` rather than its body), `arrival_prompt`, `arrival_thanks`, `monitor_will_call`, `monitor_alert_missed_checkin`, `monitor_alert_not_arrived`, `idle_help`.

Sent by the Watchdog, outside the outbox: `degraded_mode_traveller`,
`degraded_mode_monitor`, `monitoring_restored_traveller`,
`monitoring_restored_monitor`. The list is `WATCHDOG_PURPOSES` in
`src/server/db/repo/message-log.ts`, which the sweep's recovery path excludes.

Required wording (adjust only for length):

- Start confirmation: "Waycheck: Journey started. Check-ins at {times}. Reply OK to each. Reply ARRIVED when you arrive. Your Monitor is {name}, {phone}."
- Check-in prompt: "Waycheck check-in {n} of {total}: reply OK if you are safe."
- Arrival prompt: "Waycheck: Have you arrived at {destination}? Reply YES or NO."
- Missed Check-in alert to the Monitor: "Waycheck ALERT: {traveller} did not answer check-in {n} on their Journey from {start} to {destination}. Due {HH:MM}. Please call {traveller phone}."
- Not-arrived alert to the Monitor: "Waycheck ALERT: {traveller} has not confirmed arrival at {destination}. Expected {HH:MM}. Please call {traveller phone}."
- Degraded Mode to the Traveller, fixed by `SPEC.md` Reliability 4: "Waycheck monitoring is interrupted. Your Monitor has been told. Call {monitor phone} if you need help."

Times in texts use the Company time zone in 24-hour form.

## Watchdog

`src/watchdog.ts` runs `runWatchdogCycle` every `WATCHDOG_INTERVAL_SEC`. One cycle:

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
| `WATCHDOG_INTERVAL_SEC` | 60 | yes |
| `JOB_OVERDUE_GRACE_MIN` | 5 | yes |
| `VOICE_REPLY_WINDOW_MIN` | 10 | yes. T2, the keypress window on the Voice Confirmation |
| `DEADMAN_URL` | unset | yes. The Watchdog warns at startup when it is unset |
| `SMS_PROVIDER` | `fake` | yes. `twilio` also requires the three below |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | unset | yes |
| `PUBLIC_BASE_URL` | unset | yes. Required for `twilio`: Twilio signs the URL it calls |
| `TWILIO_STATUS_CALLBACK_URL` | unset | yes. Without it a send never reaches `delivered` |
| `DELIVERY_WAIT_MIN` | 5 | yes. The delivery wait D in `SPEC.md` Reliability 1 |
| `SMTP_HOST` | unset | yes. Unset means `LogMailer`: email is written at `warn`, not sent |
| `SMTP_PORT` | 1025 | yes |
| `SMTP_SECURE` | false | yes |
| `SMTP_USER`, `SMTP_PASSWORD` | unset | yes. Omitted together for Mailpit, which needs no login |
| `MAIL_FROM` | `waycheck@localhost` | yes |
| `OPERATOR_EMAIL` | unset | yes. Where an Undelivered Alert goes. Unset is logged as an error, never silent |

## Errors and logging

- Throw typed errors (`InvalidTransitionError`, `ValidationError`). Never return `null` to mean failure.
- A job that cannot finish throws. pg-boss retries it and records the failure.
- Log with structured fields: `journeyId`, `checkInId`, `messageId`. Never log message bodies from Travellers at info level, and mask phone numbers.
- Health: `GET /api/health` returns 200 only if a trivial database query succeeds, and reports `heartbeatAgeSec` (null when the worker has never beaten) plus `heartbeatFresh` against `HEARTBEAT_STALE_SEC`. The endpoint reports; the Watchdog decides what to do about it.

## Known gaps in the slice

These are accepted only because the slice is test-only. Each has a child issue.

- There is no web console at all: no Better Auth, no role gate and no page a Monitor or an Admin can open. The Live Board's data layer is built, `readLiveBoard` in `src/server/db/repo/live-board.ts` with the staleness and health rules in `src/server/domain/live-board.ts`, but nothing serves it over HTTP, and that is deliberate: the board shows a Traveller's whereabouts and phone number, so it waits for Better Auth and the role model rather than being exposed to anyone who knows the URL. Until the page lands, an Undelivered Alert is visible only in the email to the operator and in a log line. (Console with Better Auth and Live Board.)
- Nothing manages the Fallback list. The `fallback` table and the per-person ladder work, but rows are created by hand or by `pnpm seed`; adding, removing or reordering a Fallback needs the Settings page. (Settings page.)
- Twilio credentials come from the environment rather than from the encrypted per-Company rows that `adr/0001-companies-supply-their-own-service-keys.md` calls for, so one deployment carries one Company's Twilio account. (Settings page.)
- Degraded Mode texts the Traveller and the Monitor, not the Admins: no Admin identity exists until Better Auth lands, and `SPEC.md` Reliability 4 wants all three. (Console with Better Auth.)
- The Undelivered Alert emails the operator only, where `SPEC.md` wants every Admin as well. The same missing Admin identity is the reason. (Console with Better Auth.)
- The hourly per-Company messaging health check in `SPEC.md` Reliability 8 is not built. The gateway it would send through exists; what is missing is a real Twilio account to measure against, because a check that only ever sees `FakeGateway` succeed would prove nothing. START failing closed on an open outage is the whole of Reliability 8 today. (Messaging health check.)
- An Approver has no alerts yet, so `SPEC.md` Reliability 2's "Monitor **or Approver** alert" is half built. (Risk Score and Approval.)
- A flagged Journey stays `underway` until the Traveller replies. The Monitor cannot close it. (Console.)
- `phone.ts` accepts `+1` North American Numbering Plan numbers only, a shortcut documented at `src/server/domain/phone.ts:9`. The first Company outside the NANP needs `libphonenumber-js` in its place. (First Company outside the NANP.)
