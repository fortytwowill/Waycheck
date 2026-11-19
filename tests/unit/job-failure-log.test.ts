import { describe, expect, it } from 'vitest';

import { loggingFailures, type JobHandler } from '@/server/jobs/boss';
import type { Logger, LogFields } from '@/server/log';

/** Collects the structured records the logger would have written. */
function collectingLog(): { log: Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const write = (level: string) => (message: string, fields?: LogFields): void => {
    records.push({ level, msg: message, ...fields });
  };
  const log: Logger = {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    child: () => log,
  };
  return { log, records };
}

describe('loggingFailures', () => {
  // protects: invariant 1, a throwing job is logged before pg-boss retries it
  // fails_when: a failing job is retried silently and neither the operator
  // nor the error reporter ever hears of it
  // no_claim: does not prove pg-boss's polling path calls the wrapper, which
  // cannot be driven without sleeping
  it('logs one error line and rethrows the same error', async () => {
    const { log, records } = collectingLog();
    const boom = new Error('handler broke');
    const handler: JobHandler = async () => {
      throw boom;
    };
    const wrapped = loggingFailures('message.send', handler, log);

    await expect(wrapped({})).rejects.toBe(boom);

    const failures = records.filter((r) => r.level === 'error');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ msg: 'job failed', queue: 'message.send' });
    expect(failures[0]!.error).toBe(boom);
  });

  // protects: a healthy handler runs without noise
  // fails_when: the wrapper itself writes records for successful jobs
  // no_claim: none beyond protects
  it('writes nothing when the handler resolves', async () => {
    const { log, records } = collectingLog();
    const handler: JobHandler = async () => undefined;

    await loggingFailures('message.send', handler, log)({});

    expect(records).toHaveLength(0);
  });
});
