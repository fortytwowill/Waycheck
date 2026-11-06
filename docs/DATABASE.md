# Database

Postgres 16 or newer. Drizzle ORM with the `postgres` driver and `drizzle-kit` migrations, the same style as iCTRL's `server/db/schema.ts`. Schema file: `src/server/db/schema.ts`.

## Conventions

- Table and column names are `snake_case`. TypeScript fields are `camelCase`.
- Domain table ids are `uuid` with `default gen_random_uuid()`. Better Auth tables use text ids and arrive later.
- All timestamps are `timestamptz`. Store UTC. The Company time zone is used only to parse and show times.
- Phone numbers are stored in E.164 (`+14035550101`). Normalise on the way in, with one function in `src/server/domain/phone.ts`.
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
CREATE TYPE declaration_step  AS ENUM ('start_point', 'destination', 'departure', 'arrival', 'hands_free');
CREATE TYPE check_in_state    AS ENUM ('scheduled', 'prompted', 'confirmed', 'flagged');
CREATE TYPE message_direction AS ENUM ('inbound', 'outbound');
CREATE TYPE message_status    AS ENUM ('pending', 'sent', 'delivered', 'undelivered', 'failed', 'received');
```

## Tables

```sql
CREATE TABLE company (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  time_zone     text NOT NULL,                 -- IANA, e.g. 'America/Edmonton'
  sms_number    text NOT NULL UNIQUE,          -- E.164 number that Travellers text
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE person (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES company(id),
  name          text NOT NULL,
  phone         text NOT NULL,                 -- E.164
  role          person_role NOT NULL,
  consent       consent_status NOT NULL DEFAULT 'pending',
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
  last_inbound_at         timestamptz NOT NULL DEFAULT now(),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journey_declaring_has_step
    CHECK ((state = 'declaring') = (declaration_step IS NOT NULL)),
  CONSTRAINT journey_arrival_after_departure
    CHECK (expected_arrival IS NULL OR planned_departure IS NULL OR expected_arrival > planned_departure),
  CONSTRAINT journey_close_reason_values
    CHECK (close_reason IS NULL OR close_reason IN
      ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input'))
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
  prompt_sent_at  timestamptz,
  replied_at      timestamptz,
  flag_alerted_at timestamptz,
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
```

Inbound dedupe: inserting an inbound row with an existing `provider_sid` violates the unique index. The handler treats that as "already processed" and stops.

Outbound idempotency: the dedupe key is `<purpose>:<entity id>[:<seq>]`, for example `checkin_prompt:<check_in id>` or `monitor_alert_missed_checkin:<check_in id>`. Inserting the same key twice is a no-op.

## Seed data

`pnpm seed` is idempotent (upsert on the unique keys) and creates:

| Row | Values |
|---|---|
| Company | name "Test Co", time zone `America/Edmonton`, sms number `+14035550100` |
| Monitor | "Morgan Monitor", `+14035550102`, consent `granted` |
| Traveller | "Taylor Traveller", `+14035550101`, consent `granted` |

These are fictional numbers. Running the seed twice leaves exactly one Company, one Monitor and one Traveller.

## Job storage

`pg-boss` creates and owns its own schema (`pgboss`) in the same database. Never write to it by hand. Check the current pg-boss docs for its Postgres version requirement when installing.

## Later (not in the slice)

- Better Auth tables (`user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`). `company` gains a unique `organization_id` linking it to a Better Auth organization.
- `company_credentials` (encrypted Twilio, Google, weather keys), `company_settings` (thresholds, timings, tables), `approval`, `incident`, `fallback` lists, audit log, retention job.
- Declared sleep and condition answers are sensitive. They get a separate table with a retention timestamp when the Risk Score lands. Declared Weather is not sensitive and stays on `journey`.
- The Risk Score issue adds `CREATE TYPE weather_condition AS ENUM ('clear', 'rain', 'snow', 'fog_or_smoke', 'ice', 'wind', 'other')`, ordered to match the numbers a Traveller replies with in `BACKEND.md`. It adds `declared_weather weather_condition` and `fetched_weather weather_condition` to `journey`, both nullable because a Journey declared before the weather source answers has neither, plus `weather_verified boolean NOT NULL DEFAULT false` for the fail-closed case in `SPEC.md`. It also adds `weather` and the four other Risk Score steps to the `declaration_step` enum.
