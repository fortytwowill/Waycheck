import { describe, expect, it } from 'vitest';
import { createLogger, maskPhone, type LogFields } from '@/server/log';

function capture(level: 'debug' | 'info' | 'warn' | 'error' = 'debug') {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    now: () => new Date('2026-03-01T08:00:00.000Z'),
    sink: (line) => lines.push(line),
  });
  return {
    logger,
    records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('maskPhone', () => {
  // protects: invariant 7, a logged phone number keeps only its last four digits
  // fails_when: the full number, the country code or the area code survives
  // no_claim: does not prove every call site uses a masked field name
  it('keeps only the last four digits', () => {
    expect(maskPhone('+14035550101')).toBe('***0101');
    expect(maskPhone('403 555 0199')).toBe('***0199');
  });

  // protects: a short or malformed value is not partly revealed
  // fails_when: a three-digit value is echoed back in full
  // no_claim: none beyond protects
  it('fully masks a value with fewer than four digits', () => {
    expect(maskPhone('911')).toBe('***');
    expect(maskPhone('')).toBe('***');
  });
});

describe('createLogger', () => {
  // protects: invariant 7, phone fields are masked wherever they appear
  // fails_when: a phone number reaches a log line unmasked, at any nesting depth
  // no_claim: only the field names in PHONE_FIELDS are covered; a phone number
  //   logged under an unlisted key such as "note" is not masked
  it('masks phone numbers in top-level and nested fields', () => {
    const { logger, records } = capture();

    logger.info('inbound text', {
      from: '+14035550101',
      journey: { travellerPhone: '+14035550102', id: 'j-1' },
    });

    const [record] = records();
    expect(record?.from).toBe('***0101');
    expect((record?.journey as LogFields).travellerPhone).toBe('***0102');
    expect((record?.journey as LogFields).id).toBe('j-1');
  });

  // protects: invariant 7, a secret never reaches a log line
  // fails_when: a token or connection string is echoed, even partly
  // no_claim: covers only the listed secret field names, not arbitrary ones
  it('redacts secret fields outright', () => {
    const { logger, records } = capture();

    logger.warn('startup', { authToken: 'abc123', databaseUrl: 'postgres://u:p@h/db' });

    const [record] = records();
    expect(record?.authToken).toBe('[redacted]');
    expect(record?.databaseUrl).toBe('[redacted]');
    expect(JSON.stringify(record)).not.toContain('abc123');
  });

  // protects: invariant 1, a failure leaves a readable record rather than "{}"
  // fails_when: an Error serialises to an empty object and the cause is lost
  // no_claim: does not assert the stack's contents, only that it is carried
  it('serialises an Error with its name, message and stack', () => {
    const { logger, records } = capture();

    logger.error('send failed', { error: new Error('gateway refused') });

    const [record] = records();
    const error = record?.error as Record<string, unknown>;
    expect(error.name).toBe('Error');
    expect(error.message).toBe('gateway refused');
    expect(error.stack).toBeTypeOf('string');
  });

  // protects: LOG_LEVEL actually suppresses quieter records
  // fails_when: a debug line is written when the level is warn
  // no_claim: does not prove the level comes from the environment
  it('drops records below the configured level', () => {
    const { logger, records } = capture('warn');

    logger.debug('noise');
    logger.info('also noise');
    logger.error('kept');

    expect(records()).toHaveLength(1);
    expect(records()[0]?.msg).toBe('kept');
  });

  // protects: a child logger carries context onto every later record
  // fails_when: bound fields are dropped, or leak back onto the parent
  // no_claim: none beyond protects
  it('carries bound fields through a child without touching the parent', () => {
    const { logger, records } = capture();

    const child = logger.child({ journeyId: 'j-1' });
    child.info('check-in due');
    logger.info('unrelated');

    const [first, second] = records();
    expect(first?.journeyId).toBe('j-1');
    expect(second?.journeyId).toBeUndefined();
  });

  // protects: every record is one JSON line with a timestamp and a level
  // fails_when: the shape changes so a log reader cannot parse it
  // no_claim: does not check the output stream, which the sink replaces here
  it('writes one JSON line carrying time, level and message', () => {
    const { logger, records } = capture();

    logger.info('ready');

    expect(records()[0]).toMatchObject({
      time: '2026-03-01T08:00:00.000Z',
      level: 'info',
      msg: 'ready',
    });
  });
});
