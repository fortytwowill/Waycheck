# Database

Postgres 16 or newer. Drizzle ORM with the `postgres` driver and `drizzle-kit` migrations, the same style as iCTRL's `server/db/schema.ts`. Schema file: `src/server/db/schema.ts`.

## Conventions

- Table and column names are `snake_case`. TypeScript fields are `camelCase`.
- Domain table ids are `uuid` with `default gen_random_uuid()`. Better Auth tables use text ids and arrive later.
- All timestamps are `timestamptz`. Store UTC. The Company time zone is used only to parse and show times.
- Phone numbers are stored in E.164 (`+14035550101`). Normalise on the way in, with one function in `src/server/domain/phone.ts`. That function is a documented shortcut: it accepts `+1` North American Numbering Plan numbers only, and moves to a full library when a Company outside the NANP enrols.
- Every table has `created_at`. Mutable tables also have `updated_at`.
- Foreign keys use `ON DELETE RESTRICT`. Nothing in the slice deletes rows.
- Enums are real Postgres enums. Adding a value is a migration.
- A state column is changed only by the transition function (see `BACKEND.md`). Never update `state` anywhere else.
- Migrations are generated, reviewed and committed. Never edit an applied migration. Never run `drizzle-kit push` against a shared database.

## Enums

```sql
CREATE TYPE person_role       AS ENUM ('traveller', 'monitor');
CREATE TYPE consent_status    AS ENUM ('pending', 'granted', 'revoked');
CREATE TYPE journey_state     AS ENUM ('declaring', 'ready', 'underway', 'arrived', 'cancelled', 'expired');
CREATE TYPE declaration_step  AS ENUM ('start_point', 'destination', 'departure', 'arrival', 'hours_slept', 'physical_condition', 'mental_condition', 'weather', 'road_conditions', 'night_travel', 'phone_coverage', 'hands_free');
CREATE TYPE road_condition     AS ENUM ('dry', 'wet', 'snow', 'ice', 'closure', 'other');   -- reply numbers 1 to 6
CREATE TYPE night_travel_answer AS ENUM ('yes', 'no', 'unsure');
CREATE TYPE check_in_state    AS ENUM ('scheduled', 'prompted', 'confirmed', 'flagged', 'acknowledged', 'skipped');
CREATE TYPE message_direction AS ENUM ('inbound', 'outbound');
CREATE TYPE message_channel   AS ENUM ('sms', 'voice');
CREATE TYPE message_status    AS ENUM ('pending', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'received');
```

`sending` is the claim state: it marks a send genuinely in flight. A failed
gateway call returns the row to `pending` so the retry can claim it, and only a
crash leaves a row stranded in `sending` for the sweep to recover.

`message_channel` exists because the escalation ladder switches channel when a
text is not confirmed (`SPEC.md` Reliability 2). Two rows for the same alert
would otherwise be indistinguishable, and the escalation could not tell whether
the voice rung had already been tried.

## Tables

```sql
CREATE TABLE company (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  time_zone     text NOT NULL,                 -- IANA, e.g. 'America/Edmonton'
  sms_number    text NOT NULL UNIQUE,          -- E.164 number that Travellers text and the Company sends from
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE person (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES company(id),
  name          text NOT NULL,
  phone         text NOT NULL,                 -- E.164
  role          person_role NOT NULL,
  consent       consent_status NOT NULL DEFAULT 'pending',
  emergency_contact_name         text,                -- all three or none: check person_emergency_contact_complete
  emergency_contact_phone        text,                -- E.164
  emergency_contact_relationship text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, phone)
);
CREATE INDEX person_company_role_idx ON person (company_id, role);

CREATE TABLE journey (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES company(id),
  traveller_id            uuid NOT NULL REFERENCES person(id),
  monitor_id              uuid NOT NULL REFERENCES person(id),
  state                   journey_state NOT NULL DEFAULT 'declaring',
  declaration_step        declaration_step,            -- non-null only while state = 'declaring'
  bad_input_count         integer NOT NULL DEFAULT 0,
  start_point             text,
  destination             text,
  planned_departure       timestamptz,
  expected_arrival        timestamptz,
  hands_free              boolean,
  started_at              timestamptz,
  arrival_prompt_sent_at  timestamptz,
  arrival_alert_sent_at   timestamptz,
  arrived_at              timestamptz,
  close_reason            text,
  closed_by_user_id       text REFERENCES auth_user(id),  -- set only with close_reason 'monitor_closed'
  close_note              text,                           -- the Monitor's written reason, 1-500 chars
  arrival_extended_to     timestamptz,                    -- latest Arrival Extension; null when never extended
  extension_count         integer NOT NULL DEFAULT 0,     -- names the arrival round in dedupe and job keys
  last_inbound_at         timestamptz NOT NULL DEFAULT now(),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journey_declaring_has_step
    CHECK ((state = 'declaring') = (declaration_step IS NOT NULL)),
  CONSTRAINT journey_arrival_after_departure
    CHECK (expected_arrival IS NULL OR planned_departure IS NULL OR expected_arrival > planned_departure),
  CONSTRAINT journey_close_reason_values
    CHECK (close_reason IS NULL OR close_reason IN
      ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input', 'monitor_closed')),
  -- monitor_closed needs closed_by_user_id and close_note; no other reason may set closed_by_user_id
  CONSTRAINT journey_monitor_close_recorded CHECK (close_reason IS DISTINCT FROM 'monitor_closed' OR (closed_by_user_id IS NOT NULL AND close_note IS NOT NULL)),
  CONSTRAINT journey_closed_by_only_monitor_close CHECK (closed_by_user_id IS NULL OR close_reason = 'monitor_closed')
);
-- One active Journey per Traveller.
CREATE UNIQUE INDEX journey_one_active_per_traveller
  ON journey (traveller_id) WHERE state IN ('declaring', 'ready', 'underway');
CREATE INDEX journey_company_state_idx ON journey (company_id, state);

CREATE TABLE check_in (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journey_id      uuid NOT NULL REFERENCES journey(id),
  seq             integer NOT NULL,                   -- 1-based
  total           integer NOT NULL,                   -- Check-ins in this Journey
  due_at          timestamptz NOT NULL,
  state           check_in_state NOT NULL DEFAULT 'scheduled',
  reprompted      boolean NOT NULL DEFAULT false,     -- one re-prompt per Check-in
  voice_called_at timestamptz,                        -- the Voice Confirmation claim; a flag, not a state
  prompt_sent_at  timestamptz,
  replied_at      timestamptz,
  flag_alerted_at timestamptz,
  acknowledged_at timestamptz,                        -- set once when a Monitor presses Acknowledge
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (journey_id, seq)
);

CREATE TABLE message_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES company(id),
  person_id     uuid REFERENCES person(id),           -- null for unknown senders
  journey_id    uuid REFERENCES journey(id),
  direction     message_direction NOT NULL,
  channel       message_channel NOT NULL DEFAULT 'sms',  -- every row written before voice existed was a text
  to_phone      text,                                 -- E.164 recipient when person_id is null (an enrolment invitation)
  purpose       text NOT NULL,                        -- see BACKEND.md message purposes
  body          text NOT NULL,
  status        message_status NOT NULL,
  provider_sid  text,                                 -- Twilio SID, or a synthetic one from the simulator
  dedupe_key    text,                                 -- outbound idempotency key
  attempts      integer NOT NULL DEFAULT 0,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX message_log_provider_sid_uniq ON message_log (provider_sid) WHERE provider_sid IS NOT NULL;
CREATE UNIQUE INDEX message_log_dedupe_key_uniq   ON message_log (dedupe_key)   WHERE dedupe_key   IS NOT NULL;
CREATE INDEX message_log_pending_idx ON message_log (created_at) WHERE status = 'pending';
-- Added with the claim state, so the sweep's stranded-claim clause reads an index
-- instead of scanning the table.
CREATE INDEX message_log_sending_idx ON message_log (updated_at) WHERE status = 'sending';
-- Journey-scoped reads: the Live Board's per-Journey aggregates and any listing
-- for one Journey.
CREATE INDEX message_log_journey_idx ON message_log (journey_id);
```

`message_log.to_phone` holds the E.164 recipient of an outbound text to someone
who is not enrolled yet (an enrolment invitation), when `person_id` is null. The
check `message_log_outbound_has_recipient` refuses an outbound row with neither.
The send job reads `coalesce(person.phone, message_log.to_phone)`.

Inbound dedupe: inserting an inbound row with an existing `provider_sid` violates the unique index. The handler treats that as "already processed" and stops.

Outbound idempotency: the dedupe key is `<purpose>:<entity id>[:<seq>]`, for example `checkin_prompt:<check_in id>` or `monitor_alert_missed_checkin:<check_in id>`. Inserting the same key twice is a no-op.

### enrolment

An Admin's invitation to one would-be Traveller, Monitor or Approver and what they sent back
(`GLOSSARY.md`, "Enrolment"). A `person` row is created or re-granted only on
approval; until then the number is unknown to `handleInbound`.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `company_id` | uuid NOT NULL → `company` | restrict on delete |
| `role` | `person_role` NOT NULL DEFAULT `traveller` | who the invitation is for. The default fills rows written before Monitors and Approvers could be invited |
| `invited_phone`, `invited_email` | text | what the Admin typed: E.164 and lower-case. At least one is set |
| `token_hash` | text NOT NULL UNIQUE | SHA-256 of the link's token. The token itself is never stored |
| `token_expires_at` | timestamptz NOT NULL | `ENROLMENT_LINK_TTL_DAYS` after the link was sent |
| `link_sent_at` | timestamptz NOT NULL | moves on every resend |
| `invited_by_user_id` | text NOT NULL → `auth_user` | |
| `state` | `enrolment_state` NOT NULL DEFAULT `invited` | `invited`, `submitted`, `approved`, `rejected`, `cancelled`. Written only through `transitionEnrolment` |
| `name`, `phone`, `email`, `emergency_contact_name`, `emergency_contact_phone`, `emergency_contact_relationship`, `consented_at`, `duties_accepted_at`, `submitted_at` | text / timestamptz | what the person sent. `name`, `phone`, `email`, `consented_at` and `submitted_at` are set once `state` is `submitted` or later. A Traveller also sends the emergency contact; a Monitor or Approver instead sends `duties_accepted_at`, when they ticked that they accept the role's duties |
| `decided_by_user_id`, `decided_at` | text → `auth_user`, timestamptz | the Admin's decision |
| `person_id` | uuid → `person` | set on approval, and only then |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

Constraints: `enrolment_has_contact`, `enrolment_submitted_complete`
and `enrolment_approved_has_person` (checks). Two partial unique
indexes, `enrolment_open_phone_uniq` and `enrolment_open_email_uniq`,
allow one open (`invited` or `submitted`) invitation per number and per email in
a Company; a rejected, cancelled or approved row frees them.

### fallback

A Company's two ordered contact lists, one per `ladder` (`GLOSSARY.md`,
"Fallback"). On the `monitor` list, position 1 is the Monitor every new Journey
gets and positions 2 and up are their Fallbacks; the `approver` list works the
same way. `company` no longer points at a Monitor or Approver: the top row is
the Monitor (or Approver).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `company_id` | uuid NOT NULL → `company` | restrict on delete |
| `person_id` | uuid NOT NULL → `person` | restrict on delete |
| `ladder` | `fallback_ladder` NOT NULL DEFAULT `monitor` | `monitor` or `approver`: each ladder has its own position run |
| `position` | integer NOT NULL | 1-based. Position 1 is the Monitor (or Approver); 2 and up are Fallbacks |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

Constraints: `unique (company_id, ladder, position)`, `unique (company_id, ladder, person_id)`
and `check (position > 0)`. A repeated position or a person listed twice would
silently shorten the ladder.

Positions need **not** be contiguous. The escalation reads the list in order,
not by position: the k-th person after the Journey's own Monitor. A Journey keeps
the Monitor it was declared with, so if the list is reordered while it is
underway, that Monitor is skipped as a Fallback and the new top person is tried
in their place. The Monitor list is never left empty: Settings refuses to remove
its last person.

### tz_baseline

What one process computed as a time-zone offset, so every other can check that
it agrees. Added by the time-zone guard.

| Column | Type | Notes |
|---|---|---|
| `zone` | text PK | IANA zone, as held on `company.time_zone` |
| `probe_offset_min` | integer NOT NULL | minutes from UTC at `TZ_PROBE_INSTANT`; negative west of Greenwich |
| `tzdata` | text NOT NULL | the recording runtime's tzdata release, for the error message |
| `recorded_by` | text NOT NULL | `web`, `worker` or `watchdog` |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

The primary key settles the race: the first process to start writes, and every
later one reads and compares. A mismatch refuses to start
(`src/server/tz-guard.ts`). `delete from tz_baseline;` re-baselines after a
deliberate runtime upgrade.

### heartbeat

Written by a long-running process on a timer, read by the Watchdog. Added by the
Watchdog child issue.

| Column | Type | Notes |
|---|---|---|
| `process` | text PK | `worker` and `watchdog`. A second worker replica writes its own row under its own name |
| `beat_at` | timestamptz NOT NULL | the last beat: every `WORKER_HEARTBEAT_SEC` for `worker`; the start of the last check for `watchdog`, from which the Live Board counts down |
| `updated_at` | timestamptz NOT NULL | |

The beat is written on a plain timer, never as a job. A job would prove only
that the queue runs jobs, and the point of the beat is that this process wrote
it, so its absence means this process is gone.

### outage

A period in Degraded Mode: both the current state and the record afterwards.
Added by the Watchdog child issue.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `started_at` | timestamptz NOT NULL | when the Watchdog first found the system unhealthy |
| `ended_at` | timestamptz NULL | null while the outage is open |
| `reasons` | text NOT NULL | the failing checks, comma-separated, from `src/server/domain/health.ts` |
| `admins_emailed_at` | timestamptz NULL | when the Admins were emailed about this episode; null until then, so the email goes out once |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

Indexes:

- `outage_one_open`: `CREATE UNIQUE INDEX ... ON outage ((ended_at is null)) WHERE ended_at is null`. At most one open outage. The indexed value is the expression, not the column, because Postgres treats two NULLs as distinct and a unique index on `ended_at` itself would admit a second open row.

An open row is what refuses a START (`SPEC.md` Reliability 8). A closed row is
the outage period that Reliability 5 and the Reports need.

### messaging_health

The hourly messaging health check's latest verdict for one Company, written by the `messaging.check` job. The START gate and the Live Board read it.

| Column | Type | Notes |
|---|---|---|
| `company_id` | uuid PK | references `company(id)` ON DELETE CASCADE |
| `ok` | boolean NOT NULL | the latest verdict |
| `detail` | text NOT NULL | what the check found, shown on the Live Board |
| `checked_at` | timestamptz NOT NULL | when the check ran |
| `failing_since` | timestamptz NULL | when the current run of failures began; null while `ok` |
| `updated_at` | timestamptz NOT NULL | |

Check `messaging_health_failing_since`: `(ok) = (failing_since is null)`.

### incident

A problem the Traveller reports on an underway Journey (`docs/adr/0015`). While one is open, the timer jobs do nothing for that Journey. The Monitor resolves it from the Console with a note.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `company_id` | uuid NOT NULL | references `company(id)` ON DELETE RESTRICT |
| `journey_id` | uuid NOT NULL | references `journey(id)` ON DELETE RESTRICT |
| `state` | incident_state NOT NULL | `open` or `resolved`, default `open`; written only through `transitions.ts` |
| `type` | text NULL | `breakdown`, `road_closure`, `accident`, `weather_change` or `other`; null until the Traveller answers |
| `reported_at` | timestamptz NOT NULL | |
| `resolved_at` | timestamptz NULL | set with `resolution` when resolved |
| `resolution` | text NULL | `resumed`, `closed` or `arrived` |
| `resolved_by_user_id` | text NULL | references `auth_user(id)` ON DELETE RESTRICT; the Monitor who resolved it |
| `note` | text NULL | the Monitor's note, 1 to 500 characters |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

Indexes and checks:

- `incident_one_open_per_journey`: unique on `journey_id` where `state = 'open'`. At most one open Incident per Journey.
- `resolved` is set exactly when `resolved_at` and `resolution` are set.
- A Monitor's resolution (`resumed` or `closed`) needs `resolved_by_user_id` and a note; `arrived` needs neither.

## Seed data

`bun run seed` is idempotent (upsert on the unique keys) and creates:

| Row | Values |
|---|---|
| Company | name "Test Co", time zone `America/Edmonton`, sms number `+14035550100` |
| Monitor | "Morgan Monitor", `+14035550102`, consent `granted` |
| Traveller | "Taylor Traveller", `+14035550101`, consent `granted` |
| Monitor list | "Morgan Monitor" at `fallback.position` 1 on the `monitor` ladder, so Morgan is the Monitor; "Frankie Fallback", `+14035550103`, at position 2. Settings manages the lists from here, and a re-seed keeps an Admin's later order |

When `OPERATOR_EMAIL` is set the seed gives that address an Admin login to Test Co. `person.email` is nullable: older rows have none.

These are fictional numbers. Running the seed twice leaves exactly one Company, three people and two list rows.

## Job storage

`pg-boss` creates and owns its own schema (`pgboss`) in the same database. Never write to it by hand. Check the current pg-boss docs for its Postgres version requirement when installing.

## Later (not in the slice)

- Better Auth tables (`user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`). `company` gains a unique `organization_id` linking it to a Better Auth organization.
- `company_credentials` (encrypted Twilio, Google, weather keys), `company_settings` (thresholds, timings, tables), an audit log and a retention job.
- `company_credential` no longer has `twilio_from_number` (migration 0027): texts and calls go from `company.sms_number`.
- Built with the Risk Score: sleep and condition answers live in `declared_condition` (`journey_id` PK, `minutes_slept`, `physical_condition`, `mental_condition`, `retain_until`; no deletion job yet, the column records the deadline). `journey` holds `declared_weather` and `declared_weather_note`, `declared_road` and `declared_road_note`, `night_travel`, `phone_coverage` and `risk_score` (0–16, null for a Journey declared before the score counted only the Traveller's answers). The `*_note` columns hold the Traveller's words after "other". `company_credential` also holds the sealed Google Maps and road-condition keys, the DriveBC switch and the Company's Resend key and From (`docs/adr/0010`). `platform_setting` is one row (`id = 1`) holding `watchdog_interval_sec` (15–300) and `watchdog_check_requested_at`, set when a Monitor presses refresh or the operator saves an interval and cleared by the Watchdog when it wakes (`docs/BACKEND.md`, Watchdog).
- Declared Weather and road answers are not sensitive and stay on `journey`.
- `weather_condition` is `('clear', 'rain', 'snow', 'fog_or_smoke', 'ice', 'wind', 'other')`, ordered to match the numbers a Traveller replies with in `BACKEND.md`. `journey` no longer has `fetched_weather` or `weather_verified`: the outside sources never score (`docs/adr/0011`).

### arrival_extension

One row per Arrival Extension set from the Console, append-only, kept for the Report. `(journey_id, seq)` is unique; `seq` equals `journey.extension_count` once written. Columns: `journey_id`, `seq`, `requested_by_user_id` (→ `auth_user`), `previous_arrival`, `new_arrival` (must be later), `reason` (1-500 chars), `risk_score_before`, `risk_score_after`, `created_at`.

### approval

An Approver's sign-off on an Arrival Extension that raised the Risk Score above the threshold. One per extension (`arrival_extension_id` unique). `state` is `pending`, `approved`, `denied` or `withdrawn`, written only through `transitionApproval`. `asked_person_id` and `asked_position` say who is being asked now; `decided_by_person_id` and `decided_at` say who decided. `denial_cause` is `approver_no`, `timeout` or `no_approver`, set exactly when `state = 'denied'`.

### source_check

What the outside sources said about a declared Journey, kept for audit and never read by the Risk Score. One row per Journey, written by the `sources.check` job.

| Column | Type | Notes |
|---|---|---|
| `journey_id` | uuid PK → `journey` | restrict on delete |
| `checked_at` | timestamptz NOT NULL | when the sources were asked |
| `result` | jsonb NOT NULL | geocoded places, current weather at both ends, sunrise and sunset, the driving route, and road events near the straight line between the places. Validated on read with `SourceCheckResultSchema` (`src/server/domain/source-check.ts`); a row that no longer parses is treated as not checked. It holds no key and no URL |
| `created_at` | timestamptz NOT NULL | |
