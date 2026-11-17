import { eq } from 'drizzle-orm';

import type { SourceCheckResult } from '../../domain/source-check';
import type { Executor } from '../client';
import { sourceCheck } from '../schema';

/** Queries against `source_check`. No business rules. */

/** Stores what the outside sources said, replacing an earlier check of the same Journey. */
export async function saveSourceCheck(
  exec: Executor,
  journeyId: string,
  result: SourceCheckResult,
  now: Date,
): Promise<void> {
  await exec
    .insert(sourceCheck)
    .values({ journeyId, checkedAt: now, result })
    .onConflictDoUpdate({ target: sourceCheck.journeyId, set: { checkedAt: now, result } });
}

/**
 * The stored check, or `undefined` when none was made. `result` is `unknown`:
 * the reader validates it with `SourceCheckResultSchema`, because a row written
 * by an older version of the code must not be trusted to have today's shape.
 */
export async function findSourceCheck(
  exec: Executor,
  journeyId: string,
): Promise<{ readonly checkedAt: Date; readonly result: unknown } | undefined> {
  const [row] = await exec
    .select({ checkedAt: sourceCheck.checkedAt, result: sourceCheck.result })
    .from(sourceCheck)
    .where(eq(sourceCheck.journeyId, journeyId));
  return row;
}
