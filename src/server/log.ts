/**
 * Structured logger. Hand-written rather than pino, because the whole
 * requirement is four levels, JSON lines and phone masking, and a dependency
 * buys nothing at that size while adding a transport to configure in both the
 * Next.js and the worker process.
 *
 * Safety invariant 7: never log a secret, and mask phone numbers to the last
 * four digits. Masking happens here so no caller has to remember it.
 *
 * This is the only module allowed to write to the console; an eslint rule
 * enforces that everywhere else.
 *
 * An error-level record is also handed to error-reporting.ts, so an installer
 * with SENTRY_DSN set sees the same failures in their own Sentry project.
 */

import { reportError } from './error-reporting';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Field names whose values are phone numbers. A value under one of these keys
 * is masked wherever it appears in a log record.
 */
const PHONE_FIELDS: ReadonlySet<string> = new Set([
  'phone',
  'phoneNumber',
  'from',
  'to',
  'travellerPhone',
  'monitorPhone',
]);

/**
 * Field names that must never reach a log line at all, whatever their value.
 * Invariant 7: secrets come from the environment and are never logged.
 */
const SECRET_FIELDS: ReadonlySet<string> = new Set([
  'password',
  'token',
  'authToken',
  'apiKey',
  'secret',
  'authorization',
  'databaseUrl',
  'connectionString',
]);

const REDACTED = '[redacted]';

/**
 * Masks a phone number to its last four digits: `+14035550101` becomes
 * `***0101`. A value with fewer than four digits is fully masked rather than
 * partly revealed.
 */
export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) {
    return '***';
  }
  return `***${digits.slice(-4)}`;
}

export type LogFields = Record<string, unknown>;

function redactValue(key: string, value: unknown): unknown {
  if (SECRET_FIELDS.has(key)) {
    return REDACTED;
  }
  if (PHONE_FIELDS.has(key) && typeof value === 'string') {
    return maskPhone(value);
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return redactFields(value as LogFields);
  }
  return value;
}

/** Returns a new object; the caller's fields are never mutated. */
function redactFields(fields: LogFields): LogFields {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, redactValue(key, value)]),
  );
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds the given fields to every record it writes. */
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  /** Records below this level are dropped. */
  level: LogLevel;
  /** Supplied by the clock, so a test can assert on a fixed timestamp. */
  now: () => Date;
  /** Where a finished line goes. Overridden in tests to capture output. */
  sink?: (line: string) => void;
}

function defaultSink(line: string): void {
  // The single permitted direct write. Every other module goes through Logger.
  process.stdout.write(`${line}\n`);
}

export function createLogger(options: LoggerOptions, bound: LogFields = {}): Logger {
  const sink = options.sink ?? defaultSink;
  const threshold = LEVEL_ORDER[options.level];

  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVEL_ORDER[level] < threshold) {
      return;
    }
    const merged = { ...bound, ...(fields ?? {}) };
    const redacted = redactFields(merged);
    sink(JSON.stringify({ time: options.now().toISOString(), level, msg: message, ...redacted }));

    if (level === 'error') {
      // The Error itself carries the stack trace; everything else travels redacted.
      const cause = Object.values(merged).find((value) => value instanceof Error);
      reportError(cause ?? message, { msg: message, ...redacted });
    }
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child: (fields) => createLogger(options, { ...bound, ...fields }),
  };
}
