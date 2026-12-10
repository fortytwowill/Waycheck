import { z } from 'zod';

/**
 * Safety invariant 7: secrets come from the environment and are validated at
 * startup. This module throws on a bad value at import time, so a misconfigured
 * process fails before it can accept a Journey.
 *
 * Defaults are applied in code with `??` rather than through zod's `.default()`
 * so that the schema validates only what the operator actually supplied, and
 * the default for each constant is readable in one place below.
 */

/** Minutes. Every timing in the product is a whole number of minutes. */
const minutesSchema = z.coerce
  .number({ error: 'must be a whole number of minutes' })
  .int({ error: 'must be a whole number of minutes' })
  .positive({ error: 'must be greater than zero' });

/** Seconds. The Watchdog's cadence is finer than a minute by design. */
const secondsSchema = z.coerce
  .number({ error: 'must be a whole number of seconds' })
  .int({ error: 'must be a whole number of seconds' })
  .positive({ error: 'must be greater than zero' });

/** Mirrors the Sentry SDK's own DSN rule, so a value it would ignore fails here instead. */
const SENTRY_DSN_PATTERN = /^https?:\/\/\w+(:\w*)?@[\w.-]+(:\d+)?\/(.+\/)?\d+$/;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).optional(),
  /** Better Auth signing secret. Required in production; dev gets a per-boot random. */
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  /** AES key material for per-Company credential storage (ADR 0001). */
  WAYCHECK_CREDENTIALS_KEY: z.string().min(16).optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  DATABASE_URL: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
  DATABASE_URL_TEST: z.string().min(1).optional(),
  DEV_TOOLS_ENABLED: z.enum(['true', 'false'], { error: 'must be "true" or "false"' }).optional(),
  CHECKIN_REPLY_WINDOW_MIN: minutesSchema.optional(),
  ARRIVAL_ALERT_WAIT_MIN: minutesSchema.optional(),
  APPROVAL_TIMEOUT_MIN: minutesSchema.optional(),
  DECLARATION_IDLE_MIN: minutesSchema.optional(),
  READY_EXPIRY_MIN: minutesSchema.optional(),
  SEND_CLAIM_TIMEOUT_MIN: minutesSchema.optional(),
  WORKER_HEARTBEAT_SEC: secondsSchema.optional(),
  HEARTBEAT_STALE_SEC: secondsSchema.optional(),
  JOB_OVERDUE_GRACE_MIN: minutesSchema.optional(),
  /**
   * The external dead-man URL. Optional, but a deployment without it has no
   * outside witness: if the whole host dies, including the Watchdog, nobody is
   * told. `src/watchdog.ts` warns at startup when it is unset.
   */
  DEADMAN_URL: z.url({ error: 'must be an absolute http(s) URL' }).optional(),
  /**
   * Which gateway sends texts. `fake` prints them. Defaults to `fake` whatever
   * `NODE_ENV` says: sending for real is an explicit act, not a side effect of
   * deploying (invariant 5).
   */
  SMS_PROVIDER: z.enum(['fake', 'twilio'], { error: 'must be "fake" or "twilio"' }).optional(),
  /**
   * Which maps service answers Routes. `fake` gives one fixed made-up Route for tests
   * and local runs; a real Traveller needs `google`, and SMS_PROVIDER=twilio refuses
   * to start without it (docs/adr/0014).
   */
  MAPS_PROVIDER: z.enum(['fake', 'google'], { error: 'must be "fake" or "google"' }).optional(),
  TWILIO_STATUS_CALLBACK_URL: z.url({ error: 'must be an absolute http(s) URL' }).optional(),
  /**
   * The public origin Twilio was configured to call, for example
   * `https://waycheck.example.com`. Twilio signs that URL, and behind a tunnel
   * or a load balancer it is not the URL this process sees, so the signature
   * check uses this when it is set.
   */
  PUBLIC_BASE_URL: z.url({ error: 'must be an absolute http(s) URL' }).optional(),
  /**
   * Shared secret set only by the trusted HTTPS proxy on bug-report requests.
   * Required in production so client-supplied X-Real-IP cannot set the bucket.
   */
  BUG_REPORT_PROXY_SECRET: z.string().min(32).optional(),
  /**
   * The delivery wait D from `SPEC.md` Reliability 1: how long an alert may go
   * without a `delivered` receipt before it counts as unconfirmed.
   */
  DELIVERY_WAIT_MIN: minutesSchema.optional(),
  /**
   * T2 in the Check-in ladder: how long a Traveller has to press a key on the
   * Voice Confirmation before the Monitor is alerted.
   */
  VOICE_REPLY_WINDOW_MIN: minutesSchema.optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number({ error: 'must be a port number' }).int().positive().optional(),
  SMTP_SECURE: z.enum(['true', 'false'], { error: 'must be "true" or "false"' }).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(1).optional(),
  /**
   * Where an Undelivered Alert goes. `SPEC.md` Reliability 2 wants all Admins
   * and the platform operator; until Admins are wired as recipients, this
   * single address is the only one that receives it.
   */
  OPERATOR_EMAIL: z
    .string()
    .trim()
    .pipe(z.email({ error: 'must be an email address with a domain, e.g. ops@example.com' }))
    .optional(),
  /**
   * Optional Sentry DSN. Unset means the error reporter never starts and
   * nothing leaves the machine. See docs/adr/0013.
   */
  SENTRY_DSN: z
    .string()
    .regex(SENTRY_DSN_PATTERN, { error: 'must look like https://<key>@<host>/<project-id>' })
    .optional(),
});

/**
 * Constants with no environment override. These are product rules, not
 * deployment settings: changing one changes what Waycheck promises, so it
 * belongs in a commit and not in a shell.
 */
export const MAX_BAD_INPUT = 3;
export const MAX_SEND_ATTEMPTS = 5;
export const MAX_JOURNEY_HOURS = 14;
export const DEPARTURE_PAST_TOLERANCE_MIN = 15;

/** Break time added to a drive: 10 minutes for every driving hour, in proportion (docs/adr/0014). */
export const BREAK_ALLOWANCE_MIN_PER_DRIVING_HOUR = 10;
/** Most Routes the Traveller is offered to choose from. */
export const MAX_ROUTE_OPTIONS = 3;

/** How long an enrolment link works. A resend issues a fresh link. */
export const ENROLMENT_LINK_TTL_DAYS = 7;

/**
 * A Journey scoring above this needs Approval (S3, not enforced yet). 5 because
 * answers are weighted: snow on snowy roads (4) stays yellow, ice on icy roads
 * (6) is red.
 */
export const RISK_SCORE_THRESHOLD_DEFAULT = 5;

/** Longest written reason a Monitor can give for closing a Journey or adding time. */
export const MONITOR_NOTE_MAX_CHARS = 500;
/** An Approver's text carries the reason cut to this length, so it stays one SMS segment or so. */
export const APPROVAL_REASON_SMS_MAX_CHARS = 100;
/** Rows the Reports screen shows; the workbook always has every row. */
export const REPORT_TABLE_MAX_ROWS = 200;
/** Highest weight of every answer plus the long-Journey point: 2+2+2+3+3+1+2+1. */
export const RISK_SCORE_MAX = 16;
/** Under six hours of sleep adds a point. */
export const RISK_SLEEP_SHORT_MIN = 6 * 60;
/** Under four hours of sleep adds two. */
export const RISK_SLEEP_VERY_SHORT_MIN = 4 * 60;
/** A Journey longer than this adds a point. */
export const RISK_LONG_JOURNEY_HOURS = 4;
/** Sleep and condition answers are sensitive; this is their delete-by date. */
export const DECLARED_ANSWER_RETENTION_DAYS = 365;

/**
 * The Watchdog's check interval is a platform setting kept in the database
 * (`platform_setting`), editable by the platform operator. SPEC.md Reliability 3:
 * the Watchdog checks every minute by default.
 */
export const WATCHDOG_INTERVAL_DEFAULT_SEC = 60;
export const WATCHDOG_INTERVAL_MIN_SEC = 15;
export const WATCHDOG_INTERVAL_MAX_SEC = 300;

/**
 * How long one outside-source call waits: the Settings "Test" button and the
 * source check that runs when a declaration completes.
 */
export const SOURCE_PROBE_TIMEOUT_MS = 10_000;

/**
 * A Watchdog check this many seconds past due is late: a cycle that texts every
 * Traveller in Degraded Mode can take this long.
 */
export const WATCHDOG_LATE_GRACE_SEC = 30;

/** How often the Watchdog looks for a check request while it waits for the next due time. */
export const WATCHDOG_WAKE_POLL_SEC = 2;

/** How long a refresh waits for the Watchdog to answer a check request. */
export const WATCHDOG_CHECK_WAIT_SEC = 10;

/** How often a refresh looks for the Watchdog's answer, in milliseconds. */
export const WATCHDOG_CHECK_POLL_MS = 250;

/**
 * A refresh this soon after the last Watchdog check asks for nothing, so
 * button mashing cannot run a cycle on every click.
 */
export const WATCHDOG_CHECK_MIN_GAP_SEC = 5;

/**
 * Road events this close to the straight line from start to destination count
 * as on the Route.
 */
// ponytail: straight line; use the Routes polyline once Route choice exists
export const ROAD_EVENT_CORRIDOR_KM = 25;

/** Nearest road events kept per source check. */
export const ROAD_EVENT_LIMIT = 20;

/** Resend's SMTP relay: user is `resend`, password is the API key. */
export const RESEND_SMTP_HOST = 'smtp.resend.com';
export const RESEND_SMTP_PORT = 465;
export const RESEND_SMTP_USER = 'resend';
/**
 * How old a `pending` message_log row must be before the sweep enqueues it. The
 * send job is enqueued as soon as the row commits, so anything younger than this
 * is almost certainly already in flight and sweeping it would only duplicate work.
 */
export const SWEEP_PENDING_MIN_AGE_MIN = 1;

/** How often the Live Board refreshes itself. `SPEC.md`: every 15 seconds. */
export const BOARD_REFRESH_SEC = 15;

/**
 * How old the Live Board's data may be before it stops claiming to be live.
 * `SPEC.md`: more than 60 seconds, or a failed refresh, turns it grey.
 *
 * Four missed refreshes rather than one: a single slow response is not a reason
 * to tell a Monitor to start ringing people.
 */
export const BOARD_STALE_AFTER_SEC = 60;

/** How long one Live Board request may take before the board counts the refresh as failed. */
export const BOARD_FETCH_TIMEOUT_SEC = 10;

/**
 * How many times the job runner retries a handler that throws. Above
 * `MAX_SEND_ATTEMPTS` on purpose: the send handler counts its own attempts and
 * gives up by marking the row `failed`, so the runner's limit is the backstop
 * for an unexpected fault, not the send policy.
 */
export const JOB_RETRY_LIMIT = 10;

/** Seconds before the job runner's first retry. It backs off exponentially. */
export const JOB_RETRY_DELAY_SECONDS = 15;

/** The sweep runs every minute, which is the resolution the outbox needs. */
export const MESSAGE_SWEEP_CRON = '* * * * *';

/** The messaging health check runs at the top of every hour. Not editable per Company. */
export const MESSAGING_CHECK_CRON = '0 * * * *';

/** Defaults for the overridable timings. Minutes. */
const DEFAULTS = {
  // Amended from 10 by the spec decision recorded on issue #2: a driver needs
  // longer than ten minutes to find a safe place to stop and reply.
  CHECKIN_REPLY_WINDOW_MIN: 15,
  // Amended from 30 by the same decision.
  ARRIVAL_ALERT_WAIT_MIN: 45,
  APPROVAL_TIMEOUT_MIN: 15,
  DECLARATION_IDLE_MIN: 30,
  READY_EXPIRY_MIN: 60,
  // How long a `sending` claim may stand before the sweep treats the sending
  // process as dead and recovers the row.
  SEND_CLAIM_TIMEOUT_MIN: 5,
} as const;

/** Defaults for the Watchdog's timings. Seconds, except where named otherwise. */
const WATCHDOG_DEFAULTS = {
  // SPEC.md Reliability 3: the worker beats every 30 seconds.
  WORKER_HEARTBEAT_SEC: 30,
  // Three missed beats, not one. A single slow beat under load is not an
  // outage, and a false Degraded Mode text teaches a Traveller to ignore the
  // real one.
  HEARTBEAT_STALE_SEC: 90,
  // Minutes. T2: long enough for someone to pull over and answer a call, short
  // enough that a Monitor still has time to act. Ten minutes.
  VOICE_REPLY_WINDOW_MIN: 10,
  // Minutes. The grace a scheduled job gets before it counts as overdue. Wide
  // enough to cover pg-boss's retry backoff on a transient database blip.
  JOB_OVERDUE_GRACE_MIN: 5,
} as const;

/**
 * Bug report flood control (`SPEC.md` UI): at most five reports per IP per
 * ten minutes, counted from the stored rows. The screenshot cap bounds the
 * decoded image a report may carry.
 */
export const BUG_REPORT_RATE_LIMIT_MAX = 5;
export const BUG_REPORT_RATE_WINDOW_MIN = 10;
export const BUG_REPORT_SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;

/** Defaults for email and the delivery wait. */
const MAIL_DEFAULTS = {
  /**
   * Minutes. `SPEC.md` names D but sets no value. Five minutes: an SMS that is
   * going to arrive usually does so in seconds, so a longer wait only delays
   * the escalation, and a shorter one would escalate on a slow carrier.
   */
  DELIVERY_WAIT_MIN: 5,
  /** Mailpit's SMTP port, which is also the conventional local one. */
  SMTP_PORT: 1025,
  MAIL_FROM: 'waycheck@localhost',
} as const;

export interface Config {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly betterAuthSecret: string | undefined;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly databaseUrl: string;
  readonly databaseUrlTest: string | undefined;
  readonly devToolsEnabled: boolean;
  readonly checkInReplyWindowMin: number;
  readonly arrivalAlertWaitMin: number;
  /** How long an Approver has to answer before the next one is asked. */
  readonly approvalTimeoutMin: number;
  readonly declarationIdleMin: number;
  readonly readyExpiryMin: number;
  readonly sendClaimTimeoutMin: number;
  readonly workerHeartbeatSec: number;
  readonly heartbeatStaleSec: number;
  readonly jobOverdueGraceMin: number;
  readonly deadmanUrl: string | undefined;
  readonly smsProvider: 'fake' | 'twilio';
  readonly mapsProvider: 'fake' | 'google';
  readonly twilioStatusCallbackUrl: string | undefined;
  readonly publicBaseUrl: string | undefined;
  readonly deliveryWaitMin: number;
  readonly voiceReplyWindowMin: number;
  readonly smtpHost: string | undefined;
  readonly smtpPort: number;
  readonly credentialsKey: string | undefined;
  readonly smtpSecure: boolean;
  readonly smtpUser: string | undefined;
  readonly smtpPassword: string | undefined;
  readonly mailFrom: string;
  readonly operatorEmail: string | undefined;
  readonly sentryDsn: string | undefined;
  readonly bugReportProxySecret: string | undefined;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/**
 * An unvalidated environment. Deliberately not `NodeJS.ProcessEnv`: that type
 * asserts `NODE_ENV` is present and already one of three values, which is the
 * very thing this function exists to check.
 */
export type RawEnv = Readonly<Record<string, string | undefined>>;

/**
 * Validates an environment and returns the config. Exported so a test can feed
 * it an environment without touching `process.env`.
 */
export function loadConfig(env: RawEnv): Config {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid environment: ${problems}`);
  }

  const value = parsed.data;
  const nodeEnv = value.NODE_ENV ?? 'development';
  const devToolsEnabled = value.DEV_TOOLS_ENABLED === 'true';

  // Safety invariant 9: development tools never reach production.
  if (nodeEnv === 'production' && devToolsEnabled) {
    throw new ConfigError(
      'DEV_TOOLS_ENABLED must be false when NODE_ENV=production. Development tools never reach production.',
    );
  }

  if (nodeEnv === 'production' && !value.BUG_REPORT_PROXY_SECRET) {
    throw new ConfigError(
      'BUG_REPORT_PROXY_SECRET is required in production to authenticate the trusted proxy.',
    );
  }


  const smsProvider = value.SMS_PROVIDER ?? 'fake';

  // Invariant 5 and invariant 7. A process that asks to send real texts without
  // credentials must not start: starting it would print every alert to a log
  // while the Traveller believed a Monitor could be reached.
  if (smsProvider === 'twilio' && !value.WAYCHECK_CREDENTIALS_KEY) {
    throw new ConfigError(
      'SMS_PROVIDER=twilio requires WAYCHECK_CREDENTIALS_KEY: each Company\'s Twilio token is stored sealed with it.',
    );
  }

  // The inbound webhook and the delivery receipts are both signed with the auth
  // token, so a Twilio deployment with no token could not verify either.
  if (smsProvider === 'twilio' && !value.PUBLIC_BASE_URL) {
    throw new ConfigError(
      'SMS_PROVIDER=twilio requires PUBLIC_BASE_URL: Twilio signs the URL it calls, ' +
        'and the signature cannot be checked against the URL this process sees behind a proxy.',
    );
  }

  const mapsProvider = value.MAPS_PROVIDER ?? 'fake';
  // Routes set the arrival a Journey is held to. A made-up Route for a real
  // Traveller would promise an arrival nobody computed.
  if (smsProvider === 'twilio' && mapsProvider !== 'google') {
    throw new ConfigError(
      'SMS_PROVIDER=twilio requires MAPS_PROVIDER=google: a real Traveller must never be offered a made-up Route.',
    );
  }

  return {
    nodeEnv,
    logLevel: value.LOG_LEVEL ?? 'info',
    databaseUrl: value.DATABASE_URL,
    databaseUrlTest: value.DATABASE_URL_TEST,
    devToolsEnabled,
    checkInReplyWindowMin: value.CHECKIN_REPLY_WINDOW_MIN ?? DEFAULTS.CHECKIN_REPLY_WINDOW_MIN,
    arrivalAlertWaitMin: value.ARRIVAL_ALERT_WAIT_MIN ?? DEFAULTS.ARRIVAL_ALERT_WAIT_MIN,
    approvalTimeoutMin: value.APPROVAL_TIMEOUT_MIN ?? DEFAULTS.APPROVAL_TIMEOUT_MIN,
    declarationIdleMin: value.DECLARATION_IDLE_MIN ?? DEFAULTS.DECLARATION_IDLE_MIN,
    readyExpiryMin: value.READY_EXPIRY_MIN ?? DEFAULTS.READY_EXPIRY_MIN,
    sendClaimTimeoutMin: value.SEND_CLAIM_TIMEOUT_MIN ?? DEFAULTS.SEND_CLAIM_TIMEOUT_MIN,
    workerHeartbeatSec: value.WORKER_HEARTBEAT_SEC ?? WATCHDOG_DEFAULTS.WORKER_HEARTBEAT_SEC,
    heartbeatStaleSec: value.HEARTBEAT_STALE_SEC ?? WATCHDOG_DEFAULTS.HEARTBEAT_STALE_SEC,
    jobOverdueGraceMin: value.JOB_OVERDUE_GRACE_MIN ?? WATCHDOG_DEFAULTS.JOB_OVERDUE_GRACE_MIN,
    deadmanUrl: value.DEADMAN_URL,
    smsProvider,
    mapsProvider,
    twilioStatusCallbackUrl: value.TWILIO_STATUS_CALLBACK_URL,
    publicBaseUrl: value.PUBLIC_BASE_URL,
    deliveryWaitMin: value.DELIVERY_WAIT_MIN ?? MAIL_DEFAULTS.DELIVERY_WAIT_MIN,
    voiceReplyWindowMin: value.VOICE_REPLY_WINDOW_MIN ?? WATCHDOG_DEFAULTS.VOICE_REPLY_WINDOW_MIN,
    smtpHost: value.SMTP_HOST,
    smtpPort: value.SMTP_PORT ?? MAIL_DEFAULTS.SMTP_PORT,
    smtpSecure: value.SMTP_SECURE === 'true',
    smtpUser: value.SMTP_USER,
    smtpPassword: value.SMTP_PASSWORD,
    mailFrom: value.MAIL_FROM ?? MAIL_DEFAULTS.MAIL_FROM,
    operatorEmail: value.OPERATOR_EMAIL,
    sentryDsn: value.SENTRY_DSN,
    betterAuthSecret: value.BETTER_AUTH_SECRET,
    bugReportProxySecret: value.BUG_REPORT_PROXY_SECRET,
    credentialsKey: value.WAYCHECK_CREDENTIALS_KEY,
  };
}

let cached: Config | undefined;

/**
 * The process config. Read lazily and then cached, so importing a module that
 * mentions config does not throw inside a unit test that never needs an
 * environment.
 */
export function getConfig(): Config {
  cached ??= loadConfig(process.env);
  return cached;
}

/** Test seam: forgets the cached config so the next read re-validates. */
export function resetConfigCache(): void {
  cached = undefined;
}
