import type { Clock } from './clock';
import type { Config } from './config';
import type { Database } from './db/client';
import type { MessageGateway } from './gateway/message-gateway';
import type { Enqueue } from './jobs/queues';
import type { Logger } from './log';
import type { Mailer } from './mail/mailer';

/**
 * Everything the inbound handler and the job handlers reach the outside world
 * through. Passed as the first argument rather than imported, so a test
 * substitutes a FixedClock, a FakeGateway and a recording Enqueue without
 * mocking a module.
 */
export interface Deps {
  readonly db: Database;
  readonly clock: Clock;
  readonly log: Logger;
  readonly gateway: MessageGateway;
  /**
   * Email. Carries the Undelivered Alert, which exists because an SMS did not
   * arrive, so it deliberately shares nothing with the gateway above.
   */
  readonly mailer: Mailer;
  readonly config: Config;
  readonly enqueue: Enqueue;
}
