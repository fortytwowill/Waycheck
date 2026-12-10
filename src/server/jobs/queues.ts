import { z } from 'zod';

/**
 * Queue names and their payload schemas. Payloads hold ids only
 * (docs/BACKEND.md): a job re-reads the row, so carrying a copy of the data
 * would let a stale payload overwrite newer state.
 *
 * Handlers never import pg-boss. They take the `Enqueue` port below, so an
 * integration test can call a handler directly and read back what it queued.
 * `src/server/jobs/boss.ts` is the only module that knows pg-boss exists.
 */

const journeyId = z.object({ journeyId: z.uuid() });

export const QUEUE_PAYLOADS = {
  'message.send': z.object({ messageId: z.uuid() }),
  'message.sweep': z.object({}),
  /**
   * Checks, one delivery wait after a send, whether an alert was confirmed
   * delivered. `SPEC.md` Reliability 1 and 2.
   */
  'message.confirm': z.object({ messageId: z.uuid() }),
  'declaration.expire': journeyId,
  'ready.expire': journeyId,
  'checkin.prompt': z.object({ checkInId: z.uuid() }),
  'checkin.window': z.object({ checkInId: z.uuid() }),
  /**
   * T2 in the Check-in ladder: the keypress window on the Voice Confirmation.
   * `SPEC.md` "Escalation ladders": no keypress within T2 alerts the Monitor.
   */
  'checkin.voice.window': z.object({ checkInId: z.uuid() }),
  'arrival.prompt': journeyId,
  'arrival.alert': journeyId,
  /**
   * Asks the outside sources about a declared Journey and stores the answers for
   * audit; never changes the Risk Score (`docs/adr/0011`).
   */
  'sources.check': journeyId,
  /**
   * Offers the numbered Routes once the departure is known, so the Traveller can
   * choose one (docs/adr/0014). Stores the list and asks, or cancels the Journey.
   */
  'routes.offer': journeyId,
  /**
   * The messaging health check: one Company when `companyId` is given (on save),
   * otherwise every Company (the hourly schedule).
   */
  'messaging.check': z.object({ companyId: z.uuid().optional() }),
  /**
   * The Approver asked at `position` has had `APPROVAL_TIMEOUT_MIN` to answer: ask
   * the next one, or deny the extension when nobody is left.
   */
  'approval.timeout': z.object({ approvalId: z.uuid(), position: z.number().int().positive() }),
} as const;

export type QueueName = keyof typeof QUEUE_PAYLOADS;

export const QUEUE_NAMES = Object.keys(QUEUE_PAYLOADS) as readonly QueueName[];

export type MessageSendPayload = z.infer<(typeof QUEUE_PAYLOADS)['message.send']>;
export type JourneyPayload = z.infer<typeof journeyId>;
export type CheckInPayload = z.infer<(typeof QUEUE_PAYLOADS)['checkin.prompt']>;

export interface EnqueueOptions {
  /** Do not run before this instant. */
  readonly startAfter?: Date;
  /** Drops a duplicate job with the same key, used for the one-per-row jobs. */
  readonly singletonKey?: string;
}

export type Enqueue = (
  queue: QueueName,
  payload: unknown,
  options?: EnqueueOptions,
) => Promise<void>;

/**
 * A job a handler or the inbound path wants run. Collected during a transaction
 * and enqueued only after it commits: enqueuing inside would let a job start
 * before the row it reads exists, or survive a rollback.
 */
export interface PendingJob {
  readonly queue: QueueName;
  readonly payload: unknown;
  readonly options?: EnqueueOptions | undefined;
}
