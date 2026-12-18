import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type RawEnv } from '@/server/config';

/** The smallest environment that is valid. */
const baseEnv = {
  DATABASE_URL: 'postgres://waycheck:waycheck@localhost:5432/waycheck',
} satisfies RawEnv;

describe('loadConfig', () => {
  // protects: invariant 7, a missing database URL stops the process at startup
  // fails_when: the process boots with no database and fails later, mid-Journey
  // no_claim: does not prove the URL points at a reachable database
  it('throws when DATABASE_URL is absent', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
  });

  // protects: the two timings amended by the spec decision on issue #2
  // fails_when: either default reverts to its pre-amendment value, 10 or 30
  // no_claim: does not prove any job reads these numbers
  it('defaults the check-in reply window to 15 and the arrival wait to 45', () => {
    const config = loadConfig(baseEnv);

    expect(config.checkInReplyWindowMin).toBe(15);
    expect(config.arrivalAlertWaitMin).toBe(45);
    expect(config.approvalTimeoutMin).toBe(15);
  });

  // protects: the remaining declared defaults, including the new claim timeout
  // fails_when: a default silently changes and a timing test starts passing wrongly
  // no_claim: none beyond protects
  it('defaults the remaining timings', () => {
    const config = loadConfig(baseEnv);

    expect(config.declarationIdleMin).toBe(30);
    expect(config.readyExpiryMin).toBe(60);
    expect(config.sendClaimTimeoutMin).toBe(5);
    expect(config.logLevel).toBe('info');
    expect(config.nodeEnv).toBe('development');
  });

  // protects: credential encryption can read the configured key
  // fails_when: loadConfig drops WAYCHECK_CREDENTIALS_KEY
  // no_claim: does not prove encryption round-trips
  it('keeps the configured credential key', () => {
    expect(
      loadConfig({ ...baseEnv, WAYCHECK_CREDENTIALS_KEY: '0123456789' + 'abcdef' }).credentialsKey,
    ).toBe('0123456789' + 'abcdef');
  });

  // protects: an operator can shorten a timer to test a timeout by hand
  // fails_when: the environment value is ignored and the default wins
  // no_claim: does not cover the non-overridable constants, which take no env value
  it('lets the environment override every overridable timing', () => {
    const config = loadConfig({
      ...baseEnv,
      CHECKIN_REPLY_WINDOW_MIN: '2',
      ARRIVAL_ALERT_WAIT_MIN: '3',
      APPROVAL_TIMEOUT_MIN: '7',
      DECLARATION_IDLE_MIN: '4',
      READY_EXPIRY_MIN: '5',
      SEND_CLAIM_TIMEOUT_MIN: '1',
    });

    expect(config.checkInReplyWindowMin).toBe(2);
    expect(config.arrivalAlertWaitMin).toBe(3);
    expect(config.approvalTimeoutMin).toBe(7);
    expect(config.declarationIdleMin).toBe(4);
    expect(config.readyExpiryMin).toBe(5);
    expect(config.sendClaimTimeoutMin).toBe(1);
  });

  // protects: a bad timing value fails loudly instead of becoming NaN
  // fails_when: "soon" coerces to NaN and a timer never fires
  // no_claim: none beyond protects
  it.each(['soon', '0', '-5', '1.5', ''])('rejects %o as a timing value', (bad) => {
    expect(() => loadConfig({ ...baseEnv, CHECKIN_REPLY_WINDOW_MIN: bad })).toThrow(ConfigError);
  });

  // protects: invariant 9, development tools never reach production
  // fails_when: a production process starts with the dev console reachable
  // no_claim: does not prove the /dev routes themselves are guarded, which is child 3
  it('throws when dev tools are enabled in production', () => {
    expect(() =>
      loadConfig({ ...baseEnv, NODE_ENV: 'production', DEV_TOOLS_ENABLED: 'true' }),
    ).toThrow(/DEV_TOOLS_ENABLED must be false/);
  });

  // protects: the same flag is allowed outside production with its token
  // fails_when: the guard is too broad and blocks local development, or drops the token
  // no_claim: none beyond protects
  it('allows dev tools outside production with a token', () => {
    const token = 'a'.repeat(64);
    const config = loadConfig({
      ...baseEnv,
      NODE_ENV: 'development',
      DEV_TOOLS_ENABLED: 'true',
      DEV_TOOLS_TOKEN: token,
    });

    expect(config.devToolsEnabled).toBe(true);
    expect(config.devToolsToken).toBe(token);
  });

  // protects: enabling dev tools without a token refuses to start
  // fails_when: DEV_TOOLS_ENABLED=true boots with no unlock secret
  // no_claim: does not prove the unlock page rejects a wrong token
  it('requires DEV_TOOLS_TOKEN when dev tools are enabled', () => {
    expect(() =>
      loadConfig({ ...baseEnv, NODE_ENV: 'development', DEV_TOOLS_ENABLED: 'true' }),
    ).toThrow(/DEV_TOOLS_ENABLED=true requires DEV_TOOLS_TOKEN/);
  });

  // protects: the token shape is exactly 64 lowercase hex characters
  // fails_when: a short, uppercase or non-hex value is accepted
  // no_claim: none beyond protects
  it.each(['', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)])(
    'rejects %o as DEV_TOOLS_TOKEN',
    (bad) => {
      expect(() =>
        loadConfig({
          ...baseEnv,
          NODE_ENV: 'development',
          DEV_TOOLS_ENABLED: 'true',
          DEV_TOOLS_TOKEN: bad,
        }),
      ).toThrow(/DEV_TOOLS_TOKEN/);
    },
  );

  // protects: the flag is a strict boolean, not a truthy string
  // fails_when: "1", "yes" or "TRUE" quietly enables dev tools in production
  // no_claim: none beyond protects
  it.each(['1', 'yes', 'TRUE', 'on'])('rejects %o as DEV_TOOLS_ENABLED', (bad) => {
    expect(() => loadConfig({ ...baseEnv, DEV_TOOLS_ENABLED: bad })).toThrow(ConfigError);
  });

  // protects: an unknown NODE_ENV is caught rather than treated as development
  // fails_when: NODE_ENV=prod is accepted and the production guard never applies
  // no_claim: none beyond protects
  it('rejects an unrecognised NODE_ENV', () => {
    expect(() => loadConfig({ ...baseEnv, NODE_ENV: 'prod' })).toThrow(ConfigError);
  });

  it('requires the trusted proxy secret in production', () => {
    expect(() => loadConfig({ ...baseEnv, NODE_ENV: 'production' })).toThrow(
      /BUG_REPORT_PROXY_SECRET is required/,
    );
    expect(
      loadConfig({
        ...baseEnv,
        NODE_ENV: 'production',
        BUG_REPORT_PROXY_SECRET: 'a'.repeat(32),
      }).bugReportProxySecret,
    ).toBe('a'.repeat(32));
  });

  // protects: a Twilio deployment refuses to start without the public origin it signs
  // fails_when: the signature would be checked against a URL the process invented
  // no_claim: does not prove Twilio reaches the URL
  it('requires PUBLIC_BASE_URL for a Twilio deployment', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        SMS_PROVIDER: 'twilio',
        WAYCHECK_CREDENTIALS_KEY: '0123456789abcdef',
      }),
    ).toThrow(/SMS_PROVIDER=twilio requires PUBLIC_BASE_URL/);
  });

  // protects: the platform operator being able to sign in with the configured address
  // fails_when: an address the sign-in form refuses (ops@localhost) boots silently
  // no_claim: does not prove mail is delivered
  it('refuses an operator address with no domain and trims a valid one', () => {
    expect(() => loadConfig({ ...baseEnv, OPERATOR_EMAIL: 'ops@localhost' })).toThrow(/OPERATOR_EMAIL/);
    expect(loadConfig({ ...baseEnv, OPERATOR_EMAIL: ' Ops@Example.com ' }).operatorEmail).toBe('Ops@Example.com');
  });

  // protects: the installer's own Sentry project receiving errors, and nothing
  // being configured when the installer opted out
  // fails_when: the DSN is dropped, or an unset one becomes an empty string
  // no_claim: does not prove the SDK accepts every DSN this pattern passes
  it('keeps an unset SENTRY_DSN undefined and a set one verbatim', () => {
    expect(loadConfig(baseEnv).sentryDsn).toBeUndefined();
    expect(
      loadConfig({ ...baseEnv, SENTRY_DSN: 'https://abc123@o1.ingest.sentry.io/42' }).sentryDsn,
    ).toBe('https://abc123@o1.ingest.sentry.io/42');
  });

  // protects: a value the SDK itself would ignore fails at startup instead
  // fails_when: a malformed DSN boots the process and reporting silently dies
  // no_claim: none beyond protects
  it.each([
    'not-a-dsn',
    '',
    'https://o1.ingest.sentry.io/42',
    'https://abc123@o1.ingest.sentry.io/project',
  ])('rejects %o as SENTRY_DSN', (bad) => {
    expect(() => loadConfig({ ...baseEnv, SENTRY_DSN: bad })).toThrow(/SENTRY_DSN must look like/);
  });
});
