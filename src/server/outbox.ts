import type { Executor } from './db/client';
import { insertOutbound, type OutboundInput } from './db/repo/message-log';
import type { PendingJob } from './jobs/queues';

/**
 * The outbox write, used by the inbound handler and by every job that sends.
 *
 * Safety invariant 2: the row that announces a state change is inserted in the
 * same transaction as the change. The send job is only *collected* here and
 * enqueued by the caller after the commit, because a job that started before the
 * commit would read a row that does not exist yet, and a job enqueued inside a
 * transaction that then rolls back would send a text about something that never
 * happened.
 *
 * A deduped insert adds no job, so a handler that runs twice queues one text.
 */
export async function queueText(
  exec: Executor,
  jobs: PendingJob[],
  input: OutboundInput,
  now: Date,
): Promise<void> {
  const row = await insertOutbound(exec, input, now);
  if (row) {
    jobs.push({ queue: 'message.send', payload: { messageId: row.id } });
  }
}
