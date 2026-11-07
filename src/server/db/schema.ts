import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Schema per docs/DATABASE.md. Table and column names are snake_case;
 * TypeScript fields are camelCase. Every timestamp is timestamptz holding UTC,
 * and the Company time zone is used only to parse and display times.
 *
 * Foreign keys restrict on delete: nothing in the slice deletes a row, and a
 * Journey that loses its Traveller mid-flight would leave nobody to alert.
 */

/** Shared column set. Every table has created_at; mutable ones add updated_at. */
const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const personRole = pgEnum('person_role', ['traveller', 'monitor']);

export const consentStatus = pgEnum('consent_status', ['pending', 'granted', 'revoked']);

export const journeyState = pgEnum('journey_state', [
  'declaring',
  'ready',
  'underway',
  'arrived',
  'cancelled',
  'expired',
]);

export const declarationStep = pgEnum('declaration_step', [
  'start_point',
  'destination',
  'departure',
  'arrival',
  'hands_free',
]);

export const checkInState = pgEnum('check_in_state', [
  'scheduled',
  'prompted',
  'confirmed',
  'flagged',
]);

export const messageDirection = pgEnum('message_direction', ['inbound', 'outbound']);

/**
 * How a message travelled. `SPEC.md` Reliability 2 switches channel when SMS
 * fails, so a `message_log` row has to say which one it was: two rows for the
 * same alert are otherwise indistinguishable, and the escalation would not know
 * whether the voice step had already been tried.
 */
export const messageChannel = pgEnum('message_channel', ['sms', 'voice']);

/**
 * `sending` is the claim state, added by the spec decision on issue #2. It marks
 * a send genuinely in flight and nothing else: a failed gateway call returns the
 * row to `pending` so the retry can claim it, and only a crash leaves a row
 * stranded in `sending` for the sweep to recover.
 */
export const messageStatus = pgEnum('message_status', [
  'pending',
  'sending',
  'sent',
  'delivered',
  'undelivered',
  'failed',
  'received',
]);

export const company = pgTable('company', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** IANA zone, for example 'America/Edmonton'. */
  timeZone: text('time_zone').notNull(),
  /** E.164 number that Travellers text. */
  smsNumber: text('sms_number').notNull().unique(),
  createdAt,
});

export const person = pgTable(
  'person',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => company.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    /** E.164, normalised by src/server/domain/phone.ts on the way in. */
    phone: text('phone').notNull(),
    role: personRole('role').notNull(),
    consent: consentStatus('consent').notNull().default('pending'),
    createdAt,
    updatedAt,
  },
  (t) => [
    unique('person_company_phone_uniq').on(t.companyId, t.phone),
    index('person_company_role_idx').on(t.companyId, t.role),
  ],
);

export const journey = pgTable(
  'journey',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => company.id, { onDelete: 'restrict' }),
    travellerId: uuid('traveller_id')
      .notNull()
      .references(() => person.id, { onDelete: 'restrict' }),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => person.id, { onDelete: 'restrict' }),
    /** Written only by src/server/domain/transitions.ts. */
    state: journeyState('state').notNull().default('declaring'),
    /** Non-null only while state = 'declaring'; enforced by a check constraint. */
    declarationStep: declarationStep('declaration_step'),
    badInputCount: integer('bad_input_count').notNull().default(0),
    startPoint: text('start_point'),
    destination: text('destination'),
    plannedDeparture: timestamp('planned_departure', { withTimezone: true }),
    expectedArrival: timestamp('expected_arrival', { withTimezone: true }),
    handsFree: boolean('hands_free'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    arrivalPromptSentAt: timestamp('arrival_prompt_sent_at', { withTimezone: true }),
    arrivalAlertSentAt: timestamp('arrival_alert_sent_at', { withTimezone: true }),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    closeReason: text('close_reason'),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt,
    updatedAt,
  },
  (t) => [
    check(
      'journey_declaring_has_step',
      sql`(${t.state} = 'declaring') = (${t.declarationStep} is not null)`,
    ),
    check(
      'journey_arrival_after_departure',
      sql`${t.expectedArrival} is null or ${t.plannedDeparture} is null or ${t.expectedArrival} > ${t.plannedDeparture}`,
    ),
    check(
      'journey_close_reason_values',
      sql`${t.closeReason} is null or ${t.closeReason} in ('no_hands_free', 'traveller_cancelled', 'idle_timeout', 'not_started', 'arrived', 'bad_input')`,
    ),
    // One active Journey per Traveller. The partial unique index is the
    // guarantee; a second JOURNEY while one is live is refused by the database,
    // not by a check the handler might forget.
    uniqueIndex('journey_one_active_per_traveller')
      .on(t.travellerId)
      .where(sql`${t.state} in ('declaring', 'ready', 'underway')`),
    index('journey_company_state_idx').on(t.companyId, t.state),
  ],
);

export const checkIn = pgTable(
  'check_in',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    journeyId: uuid('journey_id')
      .notNull()
      .references(() => journey.id, { onDelete: 'restrict' }),
    /** 1-based. */
    seq: integer('seq').notNull(),
    /** Check-ins in this Journey, so a prompt can read "2 of 3". */
    total: integer('total').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    /** Written only by src/server/domain/transitions.ts. */
    state: checkInState('state').notNull().default('scheduled'),
    /** One re-prompt per Check-in, no more. */
    reprompted: boolean('reprompted').notNull().default(false),
    /**
     * When the Voice Confirmation was placed. The claim marker for the voice
     * rung of the Check-in ladder, so a job that runs twice places one call.
     *
     * A flag, not a state: a Check-in waiting for a keypress is still
     * `prompted`, so invariant 4 and the state tables are untouched.
     */
    voiceCalledAt: timestamp('voice_called_at', { withTimezone: true }),
    promptSentAt: timestamp('prompt_sent_at', { withTimezone: true }),
    repliedAt: timestamp('replied_at', { withTimezone: true }),
    flagAlertedAt: timestamp('flag_alerted_at', { withTimezone: true }),
    createdAt,
    updatedAt,
  },
  (t) => [unique('check_in_journey_seq_uniq').on(t.journeyId, t.seq)],
);

/**
 * A Company's ordered list of people to try when the Monitor does not respond
 * (`GLOSSARY.md`, "Fallback"). `SPEC.md:42`: the Monitor is an ordered list with
 * Fallbacks, so position 1 here is the person tried after the Journey's own
 * Monitor, position 2 after them, and so on.
 *
 * Added by the Fallbacks child issue.
 */
export const fallback = pgTable(
  'fallback',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => company.id, { onDelete: 'restrict' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'restrict' }),
    /** 1-based. The Journey's own Monitor is position 0 and is not a row here. */
    position: integer('position').notNull(),
    createdAt,
    updatedAt,
  },
  (t) => [
    // One person per position, and nobody twice: a list with a gap or a repeat
    // would silently shorten the ladder.
    unique('fallback_company_position_uniq').on(t.companyId, t.position),
    unique('fallback_company_person_uniq').on(t.companyId, t.personId),
    check('fallback_position_positive', sql`${t.position} > 0`),
  ],
);

export const messageLog = pgTable(
  'message_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => company.id, { onDelete: 'restrict' }),
    /** Null for an unknown sender, whose text is logged and ignored. */
    personId: uuid('person_id').references(() => person.id, { onDelete: 'restrict' }),
    journeyId: uuid('journey_id').references(() => journey.id, { onDelete: 'restrict' }),
    direction: messageDirection('direction').notNull(),
    /** Defaults to `sms`: every row written before voice existed was one. */
    channel: messageChannel('channel').notNull().default('sms'),
    /** See the message purposes in docs/BACKEND.md. */
    purpose: text('purpose').notNull(),
    body: text('body').notNull(),
    status: messageStatus('status').notNull(),
    /** Twilio SID, or a synthetic one from the simulator. */
    providerSid: text('provider_sid'),
    /** Outbound idempotency key: `<purpose>:<entity id>[:<seq>]`. */
    dedupeKey: text('dedupe_key'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt,
    updatedAt,
  },
  (t) => [
    // Inbound dedupe: a repeat provider SID violates this, which the handler
    // reads as "already processed".
    uniqueIndex('message_log_provider_sid_uniq')
      .on(t.providerSid)
      .where(sql`${t.providerSid} is not null`),
    uniqueIndex('message_log_dedupe_key_uniq')
      .on(t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
    index('message_log_pending_idx')
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    // Added with the claim state so the sweep's stranded-claim clause reads an
    // index instead of scanning the table.
    index('message_log_sending_idx')
      .on(t.updatedAt)
      .where(sql`${t.status} = 'sending'`),
    // Journey-scoped reads: the Live Board's per-Journey aggregates
    // (`undelivered_alert_count`) and any console or report listing for one
    // Journey. Without it every board refresh scanned the whole table for
    // each row.
    index('message_log_journey_idx').on(t.journeyId),
  ],
);

/**
 * What one process computed as a time-zone offset, so every other process can
 * check that it agrees.
 *
 * Each process converts a Traveller's declared wall-clock time to an instant
 * using the tzdata bundled with its own runtime. Two processes on different
 * builds therefore disagree about when a Check-in is due, by an hour, and
 * nothing else in Waycheck would notice. This table is the shared reference
 * that makes the disagreement fail closed at startup instead of becoming a
 * missed alert. See docs/TESTING.md.
 */
export const tzBaseline = pgTable('tz_baseline', {
  /** IANA zone, as held on `company.time_zone`. */
  zone: text('zone').primaryKey(),
  /** Minutes from UTC at the probe instant. Negative west of Greenwich. */
  probeOffsetMin: integer('probe_offset_min').notNull(),
  /** The recording runtime's tzdata release, for the error message. */
  tzdata: text('tzdata').notNull(),
  /** Which process recorded it, for the same reason. */
  recordedBy: text('recorded_by').notNull(),
  createdAt,
  updatedAt,
});

/**
 * One row per long-running process, rewritten every `WORKER_HEARTBEAT_SEC`.
 * The Watchdog reads it to tell a working worker from a dead one: a stalled
 * queue and everybody being safe look identical from the outside
 * (docs/adr/0006-independent-watchdog-and-fail-closed.md).
 *
 * The process name is the primary key, so a restarted worker overwrites its own
 * beat and two replicas cannot be mistaken for one another.
 */
export const heartbeat = pgTable('heartbeat', {
  /** 'worker' today. A second replica writes its own row under its own name. */
  process: text('process').primaryKey(),
  beatAt: timestamp('beat_at', { withTimezone: true }).notNull(),
  updatedAt,
});

/**
 * A period in which the Watchdog found Waycheck unhealthy: Degraded Mode.
 *
 * It is both the current state and the record. An open row (`ended_at is null`)
 * means Waycheck is degraded right now, which is what refuses a START
 * (`SPEC.md` Reliability 8), and a closed row is the outage period that
 * `SPEC.md` Reliability 5 and the Reports need afterwards.
 */
export const outage = pgTable(
  'outage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    /** Null while the outage is still open. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** The failing checks, comma-separated, as the Watchdog found them. */
    reasons: text('reasons').notNull(),
    createdAt,
    updatedAt,
  },
  (t) => [
    // At most one open outage. Two Watchdog cycles racing cannot open a second
    // episode, so the dedupe keys built from the outage id stay stable.
    //
    // The indexed value is the expression, not the column: Postgres treats two
    // NULLs as distinct, so a unique index on `ended_at` itself would let a
    // second open row through. Every open row indexes `true` and collides.
    uniqueIndex('outage_one_open')
      .on(sql`(${t.endedAt} is null)`)
      .where(sql`${t.endedAt} is null`),
  ],
);

export type Company = typeof company.$inferSelect;
export type NewCompany = typeof company.$inferInsert;
export type Person = typeof person.$inferSelect;
export type NewPerson = typeof person.$inferInsert;
export type Journey = typeof journey.$inferSelect;
export type NewJourney = typeof journey.$inferInsert;
export type CheckIn = typeof checkIn.$inferSelect;
export type NewCheckIn = typeof checkIn.$inferInsert;
export type MessageLog = typeof messageLog.$inferSelect;
export type NewMessageLog = typeof messageLog.$inferInsert;
export type Heartbeat = typeof heartbeat.$inferSelect;
export type Outage = typeof outage.$inferSelect;
export type Fallback = typeof fallback.$inferSelect;

/**
 * Why a Journey closed. Kept in step with the `journey_close_reason_values`
 * check constraint above: Postgres refuses any other value, so this type and
 * that constraint must list the same set.
 */
export type CloseReason =
  | 'no_hands_free'
  | 'traveller_cancelled'
  | 'idle_timeout'
  | 'not_started'
  | 'arrived'
  | 'bad_input';

export type JourneyState = (typeof journeyState.enumValues)[number];
export type DeclarationStep = (typeof declarationStep.enumValues)[number];
export type CheckInState = (typeof checkInState.enumValues)[number];
export type MessageStatus = (typeof messageStatus.enumValues)[number];
export type MessageDirection = (typeof messageDirection.enumValues)[number];
export type MessageChannel = (typeof messageChannel.enumValues)[number];
export type PersonRole = (typeof personRole.enumValues)[number];
export type ConsentStatus = (typeof consentStatus.enumValues)[number];

/**
 * Console identity tables, managed by Better Auth (`docs/adr/0004`): each
 * Company is one Better Auth organization, and Admin, Monitor and Approver are
 * its member roles. Console users are separate from `person` rows — Travellers
 * have no login and never appear here. An organization's `id` is the Company's
 * UUID, which makes Company ↔ organization a deterministic one-to-one.
 */

/** A console user, created when they first sign in with a magic link. */
export const authUser = pgTable('auth_user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (t) => [uniqueIndex('auth_user_email_uniq').on(t.email)]);

export const authSession = pgTable('auth_session', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  /** The cookie value the role gate looks up. */
  token: text('token').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id')
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  /** Set by the organization plugin's "switch active Company". */
  activeOrganizationId: text('active_organization_id'),
}, (t) => [uniqueIndex('auth_session_token_uniq').on(t.token)]);

export const authAccount = pgTable('auth_account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (t) => [uniqueIndex('auth_account_provider_uniq').on(t.providerId, t.accountId)]);

export const authVerification = pgTable('auth_verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

/**
 * One per Company. The id equals the Company's UUID (`docs/adr/0004`), so the
 * role gate maps a member straight onto `readLiveBoard`'s Company scope.
 */
export const authOrganization = pgTable('auth_organization', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  logo: text('logo'),
  metadata: text('metadata'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  /** Nullable: Better Auth never writes it here. */
  updatedAt: timestamp('updated_at', { withTimezone: true }),
}, (t) => [uniqueIndex('auth_organization_slug_uniq').on(t.slug)]);

/** Console roles live in `role` as Better Auth stores them: `owner`, `admin`, `monitor`, `approver`, or `member`. */
export const authMember = pgTable('auth_member', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => authOrganization.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  role: text('role').notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (t) => [
  uniqueIndex('auth_member_org_user_uniq').on(t.organizationId, t.userId),
  index('auth_member_user_idx').on(t.userId),
]);

export const authInvitation = pgTable('auth_invitation', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => authOrganization.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role'),
  status: text('status').notNull().default('pending'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  inviterId: text('inviter_id')
    .notNull()
    .references(() => authUser.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  /** Nullable: Better Auth never writes it here. */
  updatedAt: timestamp('updated_at', { withTimezone: true }),
});

export type AuthUser = typeof authUser.$inferSelect;
export type AuthSession = typeof authSession.$inferSelect;
export type AuthMember = typeof authMember.$inferSelect;

/**
 * A bug report from the Console footer (`SPEC.md` UI). Stored, then emailed to
 * the operator — the email is the notification, the row is the record, so a
 * report survives even when no operator address is configured.
 */
export const bugReport = pgTable('bug_report', {
  id: uuid('id').primaryKey().defaultRandom(),
  description: text('description').notNull(),
  /** The Console route the report was filed from. */
  route: text('route').notNull(),
  userAgent: text('user_agent'),
  /** Base64 PNG/JPEG, capped at `BUG_REPORT_SCREENSHOT_MAX_BYTES`. */
  screenshotBase64: text('screenshot_base64'),
  /** The Better Auth user, when the reporter was signed in. */
  reporterUserId: text('reporter_user_id').references(() => authUser.id, {
    onDelete: 'set null',
  }),
  /** Raw client IP, for the rate limit and for tracing a flood. */
  ipAddress: text('ip_address').notNull(),
  createdAt,
});

export type BugReport = typeof bugReport.$inferSelect;

/** Every table, for the truncate helper tests use between cases. */
export const allTables = [
  messageLog,
  checkIn,
  journey,
  fallback,
  person,
  company,
  outage,
  heartbeat,
  bugReport,
  tzBaseline,
  authSession,
  authAccount,
  authVerification,
  authMember,
  authOrganization,
  authInvitation,
  authUser,
] as const;

/**
 * Per-Company messaging credentials (`docs/adr/0001`): the Company supplies its
 * own Twilio account, stored encrypted at rest and never rendered back after
 * saving. The auth token is sealed with AES-256-GCM under
 * `WAYCHECK_CREDENTIALS_KEY` before it touches this table.
 */
export const companyCredential = pgTable('company_credential', {
  companyId: uuid('company_id')
    .primaryKey()
    .references(() => company.id, { onDelete: 'cascade' }),
  twilioAccountSid: text('twilio_account_sid').notNull(),
  twilioAuthTokenEncrypted: text('twilio_auth_token_encrypted').notNull(),
  twilioFromNumber: text('twilio_from_number').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

export type CompanyCredential = typeof companyCredential.$inferSelect;
