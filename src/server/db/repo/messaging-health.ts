import { eq } from 'drizzle-orm';

import type { MessagingVerdict } from '../../domain/messaging-health';
import type { Database, Executor } from '../client';
import { messagingHealth } from '../schema';

/** Queries against `messaging_health`. The verdict rules live in the domain. */

/** The latest recorded check for one Company. */
export interface MessagingHealth {
  readonly companyId: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly checkedAt: Date;
  /** When the current run of failures began. Null while the check passes. */
  readonly failingSince: Date | null;
}

export interface MessagingCheckOutcome {
  /** The verdict before this check, or undefined on a Company's first check. */
  readonly previous: MessagingHealth | undefined;
  readonly current: MessagingHealth;
}

export async function findMessagingHealth(
  exec: Executor,
  companyId: string,
): Promise<MessagingHealth | undefined> {
  const [row] = await exec
    .select()
    .from(messagingHealth)
    .where(eq(messagingHealth.companyId, companyId))
    .limit(1);
  return row;
}

/**
 * A run of failures keeps the instant it began; a passing check ends it. Pure, so
 * the rule the recovery mail relies on is stated once.
 */
function failingSinceAfter(
  previous: MessagingHealth | undefined,
  verdict: MessagingVerdict,
  now: Date,
): Date | null {
  if (verdict.ok) return null;
  return previous && !previous.ok && previous.failingSince ? previous.failingSince : now;
}

/**
 * Stores the verdict and returns the one it replaced, so the caller can decide
 * whether to mail. Read and write share one transaction, with the row locked, so
 * two checks of the same Company cannot both see "previously ok" and both mail
 * that messaging is down.
 */
export async function saveMessagingHealth(
  db: Database,
  companyId: string,
  verdict: MessagingVerdict,
  now: Date,
): Promise<MessagingCheckOutcome> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(messagingHealth)
      .where(eq(messagingHealth.companyId, companyId))
      .for('update');
    const previous: MessagingHealth | undefined = locked;

    const current: MessagingHealth = {
      companyId,
      ok: verdict.ok,
      detail: verdict.detail,
      checkedAt: now,
      failingSince: failingSinceAfter(previous, verdict, now),
    };
    await tx
      .insert(messagingHealth)
      .values({ ...current, updatedAt: now })
      .onConflictDoUpdate({
        target: messagingHealth.companyId,
        set: {
          ok: current.ok,
          detail: current.detail,
          checkedAt: now,
          failingSince: current.failingSince,
          updatedAt: now,
        },
      });

    return { previous, current };
  });
}
