import { PgBoss } from 'pg-boss';

import {
  JOB_RETRY_DELAY_SECONDS,
  JOB_RETRY_LIMIT,
  MESSAGE_SWEEP_CRON,
  MESSAGING_CHECK_CRON,
} from '../config';
import type { Logger } from '../log';
import { QUEUE_NAMES, type Enqueue, type QueueName } from './queues';

/**
 * The only module that knows pg-boss exists (an eslint rule enforces it).
 *
 * Everything else takes the `Enqueue` port or a plain `run(deps, payload)`
 * handler, so the whole Journey loop is testable by calling handlers directly
 * and reading back what they queued. pg-boss itself is proven by the durability
 * and end-to-end tests, not by every behaviour test.
 *
 * Retries are pg-boss's, with backoff, as docs/BACKEND.md requires. No handler
 * writes its own retry loop.
 */

/**
 * How many due jobs one `runDue` call takes. A Journey's longest burst is its
 * Check-in schedule, which `MAX_JOURNEY_HOURS` caps well below this.
 */
const RUN_DUE_BATCH_SIZE = 50;

/** A handler as the runner sees it: the payload is unvalidated until it parses it. */
export type JobHandler = (payload: unknown) => Promise<void>;

export type HandlerRegistry = Readonly<Record<QueueName, JobHandler>>;

/**
 * Invariant 1: pg-boss records a handler's throw in its own table and
 * retries, but nothing reads that table. The log line is what an operator,
 * and the error reporter, sees.
 */
export function loggingFailures(queue: QueueName, handler: JobHandler, log: Logger): JobHandler {
  return async (payload) => {
    try {
      await handler(payload);
    } catch (error: unknown) {
      log.error('job failed', { queue, error });
      throw error;
    }
  };
}

export interface BossHandle {
  /** Queues a job. Passed to handlers as `deps.enqueue`. */
  readonly enqueue: Enqueue;
  /** Registers every handler and starts polling. The worker calls this; the web process does not. */
  work(registry: HandlerRegistry): Promise<void>;
  /**
   * Runs every job currently due on one queue and returns how many ran. The
   * tests' stand-in for `work`: no polling and no sleeping, and one queue at a
   * time so a test fires the Journey's timers in the order real time would.
   *
   * A handler that throws marks its job failed for pg-boss to retry, and the
   * error is rethrown so a test cannot pass over a job that did not finish.
   *
   * `limit` caps how many jobs one call takes. A test driving a Journey with a
   * `FixedClock` passes 1: every job a real worker would still be waiting for is
   * already past its `start_after` in database time, so one at a time, in the
   * order they were created, is what keeps the sequence the Traveller sees.
   */
  runDue(queue: QueueName, handler: JobHandler, limit?: number): Promise<number>;
  /** Waits for running handlers, then closes the pool. */
  stop(): Promise<void>;
}

export interface StartBossOptions {
  readonly connectionString: string;
  readonly log: Logger;
}

/**
 * Connects, migrates pg-boss's own schema and declares every queue.
 *
 * Queues are created on every start because `createQueue` is idempotent and a
 * fresh database would otherwise reject the first `send`. A queue that is
 * declared but has no handler registered is a bug the worker's own test catches.
 */
export async function startBoss(options: StartBossOptions): Promise<BossHandle> {
  const boss = new PgBoss(options.connectionString);

  // Invariant 1: a job runner that fails quietly would stop every alert without
  // anyone noticing, so its errors go to the logger rather than nowhere.
  boss.on('error', (error: unknown) => {
    options.log.error('pg-boss error', { error });
  });

  await boss.start();

  for (const queue of QUEUE_NAMES) {
    await boss.createQueue(queue, {
      retryLimit: JOB_RETRY_LIMIT,
      retryDelay: JOB_RETRY_DELAY_SECONDS,
      retryBackoff: true,
    });
  }

  await boss.schedule('message.sweep', MESSAGE_SWEEP_CRON, {});
  await boss.schedule('messaging.check', MESSAGING_CHECK_CRON, {});

  const enqueue: Enqueue = async (queue, payload, jobOptions) => {
    await boss.send(queue, payload as object, {
      ...(jobOptions?.startAfter ? { startAfter: jobOptions.startAfter } : {}),
      ...(jobOptions?.singletonKey ? { singletonKey: jobOptions.singletonKey } : {}),
    });
  };

  return {
    enqueue,
    work: async (registry) => {
      for (const queue of QUEUE_NAMES) {
        const handler = loggingFailures(queue, registry[queue], options.log);
        // One job per fetch: the handlers are short, and a batch would let one
        // unexpected throw abandon the other jobs it was fetched with.
        await boss.work<unknown>(queue, { batchSize: 1 }, async (jobs) => {
          for (const job of jobs) {
            await handler(job.data);
          }
        });
      }
      options.log.info('worker listening', { queues: QUEUE_NAMES.length });
    },
    runDue: async (queue, handler, limit = RUN_DUE_BATCH_SIZE) => {
      const jobs = await boss.fetch<unknown>(queue, { batchSize: limit });

      for (const job of jobs) {
        try {
          await handler(job.data);
          await boss.complete(queue, job.id);
        } catch (error: unknown) {
          await boss.fail(queue, job.id, {
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }

      return jobs.length;
    },
    stop: async () => {
      await boss.stop();
    },
  };
}
