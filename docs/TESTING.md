# Testing

## Tools

vitest, real Postgres from Docker Compose (`db-test` service on port 5433, `DATABASE_URL_TEST`), no network access. A test that needs the internet is a bug in the test.

`bun run db:migrate`, `bun run seed`, and the four process entry points (`dev`, `worker`, `watchdog`, `sim`) refuse to run when the shell exports `DATABASE_URL` as the test database while `.env` names a different one: Bun's `--env-file` never overrides an exported variable, so a `DATABASE_URL` left over from a test run would silently point the process at the wrong database. Run `unset DATABASE_URL` to use `.env`, or pass `ALLOW_TEST_DB=1` to target the test database on purpose. CI configs export both variables on one database and ship no `.env`, so they are unaffected.

## Layers

| Layer | Scope | Database | Clock |
|---|---|---|---|
| Unit | `src/server/domain/**` pure functions, and the modules around them that need no database: the clock, the config loader, the logger and the web process's `register` | none | `FixedClock` |
| Integration | `handleInbound`, job handlers, transitions, repos | real, truncated between tests | `FixedClock`, advanced by hand |
| End to end | the inbound path and the real job handlers together: a full Journey from `JOURNEY` to `ARRIVED`, with every text carried by real pg-boss jobs. It calls `handleInbound` directly, the same path `bun run sim` takes, rather than running the simulator script | real | `FixedClock` with the job runner driven by `boss.fetch` in the test |

Do not sleep in tests. Advance the injected clock and run due jobs explicitly.

## Test cards

Every test, or a describe block of closely related tests, has a comment above it:

```ts
// protects: a missed Check-in produces exactly one Monitor alert
// fails_when: zero alerts, or two alerts when the job runs twice
// no_claim: does not prove the text reaches a phone; FakeGateway stands in for Twilio
it('flags an unanswered Check-in once', async () => { /* ... */ });
```

`protects` names the observable behaviour. `fails_when` names the wrong result the test rejects. `no_claim` says what green does not prove, including what is faked.

## Rules

- A bug fix starts with a failing test that reproduces it.
- Never change a test, threshold, timeout or snapshot to make it pass without saying so on its own line in the summary, with the reason.
- Use fictional numbers only: `+1403555010x`.
- Truncate tables in `beforeEach`, never rely on test order.
- Coverage target: 80% lines on `src/server/domain`. Report the observed number.

## Required tests for the slice

| Area | What | Layer |
|---|---|---|
| `phone` | E.164 normalising, rejects junk | unit |
| `parse-time` | accepts `14:30`, `1430`, `3pm`, `3 pm`, `3:00 pm` in `America/Edmonton`; rejects `25:00`, bare `3`, three-digit `930`, a departure more than `DEPARTURE_PAST_TOLERANCE_MIN` past, an arrival before departure, a duration over `MAX_JOURNEY_HOURS`; measures duration in real time across a daylight-saving change | unit |
| `reply` | classes in the table, emoji, punctuation, lower case | unit |
| `schedule` | 90 min, 2 h, 3 h, 6 h, 7 h examples from `BACKEND.md` | unit |
| `transitions` | every allowed edge works, every other edge throws | unit |
| `handleInbound` | unknown sender gets no reply; duplicate SID processed once; second `JOURNEY` while active refused | integration |
| declaration | full happy path; hands-free `NO` cancels; three bad answers cancel; idle expiry | integration |
| `START` | creates the right Check-ins and jobs; late `START` keeps duration | integration |
| Check-in | `OK` in window confirms; no reply flags and alerts Monitor once; late `OK` confirms a flagged one | integration |
| Arrival | `ARRIVED` closes; `YES` closes; `NO` alerts Monitor now; silence alerts Monitor after wait, once | integration |
| outbox | job runs twice, one message sent; gateway fails twice then succeeds; gateway always fails gives `failed` row and error log | integration |
| durability | stop the worker with a job due, restart, job runs once | integration |
| full Journey | `JOURNEY` to `ARRIVED` through `handleInbound` and real pg-boss jobs | end to end |
| dev tools guard | startup throws when `NODE_ENV=production` and `DEV_TOOLS_ENABLED=true`; `assertDevTools()` fails for a non-local host; dev routes return 404 when the flag is false | integration |
| dev isolation | the lint rule fails a file outside `src/dev` that imports from it | lint check |
| `health` | the three checks, each healthy and unhealthy; a beat exactly at the threshold is fresh, one millisecond past it is stale; a future beat is fresh, not skew to alert on | unit |
| Watchdog | a stale beat opens one outage and texts the Traveller and the Monitor once; a second cycle re-sends nothing; recovery closes the outage and texts both; a second outage announces itself; the dead-man URL is pinged only when healthy; a failed send leaves a `failed` row while the other recipient is still told; a sent-but-unrecorded text is not marked `failed`; the sweep never adopts a Watchdog row; START is refused while an outage is open and works once it closes | integration |

| `delivery` | every Twilio **message** status and every **call** status maps to one of `sent`, `delivered`, `undelivered`, `failed`; neither table reads the other's values; an unknown status returns undefined rather than guessing; the terminal set is exactly those three | unit |
| Live Board | a Journey underway is listed with its people and times; one not underway is not; the last answered Check-in is separated from the next due; flags are counted; a Degraded Mode text does not inflate the undelivered-alert count; the heartbeat age, a missing beat and an open outage are reported | integration |
| `live-board` | a failed refresh and an unknown age are both stale; the window is four refreshes; a missing heartbeat is unknown and never healthy; the stale wording is SPEC.md's | unit |
| time-zone guard | the first process records a baseline per Company zone; a later process that agrees starts and never overwrites it; one that disagrees refuses with both offsets and both tzdata in the message, and leaves the baseline alone; a Company added later is recorded by whoever sees it first | integration |
| Twilio webhooks | both answer 404 on a `fake` deployment; an unsigned request, a signature over different fields, and a signature over a different URL are all refused and change nothing; a signed text declares a Journey through `handleInbound`; a redelivered text is processed once; a receipt records delivered, undelivered with the error code, is ignored for an unknown status, and never moves a terminal row; a call receipt is mapped with the call table, so a completed call is delivered and an unanswered one is undelivered | integration |

| Voice Confirmation | T1 places the call and does not alert the Monitor; one call however many times the job runs; T2 flags and alerts; pressing 1 confirms through the shared path; another key or none confirms nothing; an unsigned request to either voice route is refused; a keypress on an already answered Check-in invents nothing | integration |
| Undelivered Alert | a confirmation is armed for an alert and for a Check-in prompt but not for other texts; an undelivered Check-in prompt brings the Voice Confirmation forward and never climbs the alert ladder; a `delivered` receipt stops the escalation; silence marks the row `undelivered` and retries once; an unconfirmed retry switches to a voice call that goes out through `placeCall`; an unconfirmed call tries the next Fallback, who gets the same three channels; only an exhausted list emails the operator; an emptied list ends the ladder and a gap in the positions ends it with an error rather than skipping a person and logs an error; no operator address still logs both errors; a confirm job runs twice without escalating twice; a missing row throws | integration |

| `voice` | the ladder read from a dedupe key, including a Fallback rung, a row with no key, and a key that must not nest one Fallback inside another; the script URL built from `PUBLIC_BASE_URL`; all five XML characters escaped; the alert spoken twice |  unit |

## Time fixtures must not depend on a time-zone rule

**Fixed 2026-11-06, the day the first CI run found it.** The fixtures now sit on
dates both tzdata releases agree on, and the suite passes under either. The
hazard it exposed in the product is real and is still unmitigated; it is
described at the end of this section.

Every test that hardcodes a UTC instant for an Edmonton wall time, or the
reverse, bakes in that zone's daylight-saving rules as they stood when the test
was written. Those rules changed: tzdata **2026e** has Alberta on permanent
daylight time, so `America/Edmonton` stays UTC-6 from November 2026 instead of
returning to UTC-7. tzdata **2026a** still has the old rule.

The offset therefore depends on the tzdata bundled with the running Node:

| Node | tzdata | 14:30 Edmonton on 2026-11-06 |
|---|---|---|
| 22.23.4 (CI) | 2026e | `20:30Z` (UTC-6, permanent MDT) |
| 26.5.0 (this machine) | 2026a | `21:30Z` (UTC-7, MST) |

`parse-time.ts` was correct throughout: it reads the offset from `Intl` rather
than assuming one, which is exactly why it followed the law change. The fixtures
were wrong, and `2026-11-06` was the worst possible fixture date because it sat
just on the far side of the change.

**The rule for new tests.** Every fixture instant now sits in mid-July 2026,
where both releases read UTC-6, and the shared constants are
`2026-07-15T16:00:00.000Z` (10:00 Edmonton) and the times derived from it. Do
not place a fixture after October 2026: the two releases disagree there, and a
test that passes here will fail in CI.

A test about a DST transition must use the **spring-forward**, 2026-03-08, which
both releases still have. There is deliberately no fall-back case: tzdata 2026e
removes the autumn transition entirely, so no date exists that both releases
agree has one. `tests/unit/parse-time.test.ts` says so where it matters.

Verified by reading the offsets for every new fixture instant out of `Intl` on
Node 26 (tzdata 2026a) and on Node 22 in a container (tzdata 2026e): identical,
including both sides of the spring-forward.

**The product hazard this exposed now fails closed.** `web`, `worker` and
`watchdog` each read the offset from their own process's tzdata, so two
processes on different Node builds would disagree about when a Check-in is due,
by an hour, for Journeys after October 2026, and nothing else in Waycheck would
notice. `src/server/tz-guard.ts` makes the first process to start record what it
computes for every Company zone and every later process compare: a disagreement
refuses to start rather than scheduling an alert an hour away.

A deliberate runtime upgrade trips it on purpose. `delete from tz_baseline;` is
the way through, and the timings are worth re-checking when you do. Still deploy
every process from one image: the guard turns a silent hour into a refusal, not
into agreement.

Bun does not report its tzdata (`tz_baseline.tzdata` reads `unknown`); the image
loads ICU 2026f files, see ADR 0012.

A test that reads the job queue's depth must call `clearJobQueue` in its
`beforeEach`. The Waycheck tables are truncated between cases but pg-boss's are
not, so jobs left by the durability and end-to-end tests otherwise read as a
stalled worker.
