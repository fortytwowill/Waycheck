# Backend

Read `DATABASE.md` first. Terms are in `GLOSSARY.md`.

## Process model

```
 Simulator (pnpm sim)        Twilio webhook (later issue)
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

- `web`: Next.js. In the slice it serves `GET /api/health`, a placeholder page and, only when development tools are enabled, the `/dev` console (`DEVTOOLS.md`).
- `worker`: `src/worker.ts`, runs every job handler. Run at least two replicas in production so one crash does not stall alerts.
- Web and worker share `src/server/**`. Nothing in `src/server` imports from `app/`.

## Layout

```
src/server/
  config.ts            zod-validated env + named constants
  clock.ts             Clock interface, SystemClock, FixedClock for tests
  log.ts               logger; masks phone numbers to last four digits
  db/
    schema.ts          Drizzle tables (see DATABASE.md)
    client.ts          postgres client factory
    repo/              one file per table: queries only, no business rules
  domain/              pure functions, no I/O, 80%+ coverage
    phone.ts           E.164 normalise
    parse-time.ts      "HH:MM" in Company time zone
    reply.ts           reply classification
    declaration.ts     declaration steps and validation
    schedule.ts        Check-in schedule from duration
    transitions.ts     the only code that changes journey/check_in state
    messages.ts        every SMS string
  gateway/
    message-gateway.ts interface
    fake-gateway.ts    in-memory, prints to the logger
  inbound/
    handle-inbound.ts
  jobs/
    boss.ts            pg-boss setup
    queues.ts          queue names and payload schemas (zod)
    handlers/          one file per job
src/worker.ts          worker entry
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
| `prompted` | `confirmed` | Traveller replies `OK` |
| `prompted` | `flagged` | `checkin.window` runs after `CHECKIN_REPLY_WINDOW_MIN` with no reply |
| `flagged` | `confirmed` | Traveller replies `OK` late. `flag_alerted_at` stays set as the record |

An unclear reply while `prompted` gets one re-prompt (`reprompted` becomes true). A second unclear reply is ignored and counts as no reply.

An `OK` with no Check-in `prompted` or `flagged` gets "No Check-in is due right now."

## Check-in schedule

`schedule.ts`, pure function:

```ts
function checkInDueTimes(startedAt: Date, duration: Duration): Date[];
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
| `departure` | What time are you leaving today? Use 24-hour time, like 14:30. | `HH:MM`, Company time zone, today, not more than 15 minutes in the past |
| `arrival` | What time do you expect to arrive? Use 24-hour time, like 18:00. | `HH:MM`, same day, after departure, duration at most 14 hours |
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
| `declaration.expire` | each declaring inbound | if Journey is `declaring` and idle past `DECLARATION_IDLE_MIN`, expire it |
| `ready.expire` | Journey becomes `ready` | if still `ready` past departure + `READY_EXPIRY_MIN`, expire it |
| `checkin.prompt` | at `due_at` | if Journey `underway` and Check-in `scheduled`: mark `prompted`, queue prompt, schedule `checkin.window` |
| `checkin.window` | prompt time + reply window | if Check-in still `prompted`: mark `flagged`, queue Monitor alert |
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

- `FakeGateway` returns a synthetic SID, records the message in memory for tests, and logs it. It can be told to fail a number of times, so tests exercise retry.
- The Twilio gateway, signature verification (`X-Twilio-Signature`), the inbound route and delivery status callbacks belong to a later child issue. Do not add the `twilio` dependency in the slice.

## SMS copy and purposes

All strings are functions in `messages.ts`. Message `purpose` values:
`declaration_question`, `declaration_hint`, `declaration_summary`, `declaration_blocked`, `journey_cancelled`, `journey_expired`, `start_confirmation`, `checkin_prompt`, `checkin_reprompt`, `checkin_none_due`, `arrival_prompt`, `arrival_thanks`, `monitor_will_call`, `monitor_alert_missed_checkin`, `monitor_alert_not_arrived`, `idle_help`.

Required wording (adjust only for length):

- Start confirmation: "Waycheck: Journey started. Check-ins at {times}. Reply OK to each. Reply ARRIVED when you arrive. Your Monitor is {name}, {phone}."
- Check-in prompt: "Waycheck check-in {n} of {total}: reply OK if you are safe."
- Arrival prompt: "Waycheck: Have you arrived at {destination}? Reply YES or NO."
- Missed Check-in alert to the Monitor: "Waycheck ALERT: {traveller} did not answer check-in {n} on their Journey from {start} to {destination}. Due {HH:MM}. Please call {traveller phone}."
- Not-arrived alert to the Monitor: "Waycheck ALERT: {traveller} has not confirmed arrival at {destination}. Expected {HH:MM}. Please call {traveller phone}."

Times in texts use the Company time zone in 24-hour form.

## Config and constants

`config.ts` parses the environment with zod, fails at startup on a bad value, and exports:

| Constant | Default | Env override |
|---|---|---|
| `CHECKIN_REPLY_WINDOW_MIN` | 10 | yes |
| `ARRIVAL_ALERT_WAIT_MIN` | 30 | yes |
| `DECLARATION_IDLE_MIN` | 30 | yes |
| `READY_EXPIRY_MIN` | 60 | yes |
| `MAX_BAD_INPUT` | 3 | no |
| `MAX_SEND_ATTEMPTS` | 5 | no |
| `MAX_JOURNEY_HOURS` | 14 | no |
| `DEPARTURE_PAST_TOLERANCE_MIN` | 15 | no |
| `DEV_TOOLS_ENABLED` | false | yes. Startup throws if true when `NODE_ENV=production` |

## Errors and logging

- Throw typed errors (`InvalidTransitionError`, `ValidationError`). Never return `null` to mean failure.
- A job that cannot finish throws. pg-boss retries it and records the failure.
- Log with structured fields: `journeyId`, `checkInId`, `messageId`. Never log message bodies from Travellers at info level, and mask phone numbers.
- Health: `GET /api/health` returns 200 only if a trivial database query succeeds, and reports the age of the newest job heartbeat once the Watchdog issue adds one.

## Known gaps in the slice

These are accepted only because the slice is test-only. Each has a child issue.

- Nobody is told if a Monitor alert fails after `MAX_SEND_ATTEMPTS` beyond an error log and a `failed` row. (Undelivered Alert, Fallbacks.)
- If the worker is down, no timers fire and nobody knows. (Watchdog.)
- A flagged Journey stays `underway` until the Traveller replies. The Monitor cannot close it. (Console.)
- No voice call. (Voice Confirmation.)
