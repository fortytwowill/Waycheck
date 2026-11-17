import { eq } from 'drizzle-orm';

import { DECLARED_ANSWER_RETENTION_DAYS } from '../../config';
import type { Executor } from '../client';
import { declaredCondition, type DeclaredCondition } from '../schema';
import { MS_PER_DAY } from '../../clock';

/** Queries against `declared_condition`: sensitive answers, kept apart with a delete-by date. */

export interface ConditionAnswers {
  readonly minutesSlept?: number | undefined;
  readonly physicalCondition?: number | undefined;
  readonly mentalCondition?: number | undefined;
}

export async function findDeclaredCondition(
  exec: Executor,
  journeyId: string,
): Promise<DeclaredCondition | undefined> {
  const [row] = await exec
    .select()
    .from(declaredCondition)
    .where(eq(declaredCondition.journeyId, journeyId));
  return row;
}

/** Stores the answers given so far. Only defined answers overwrite what is there. */
export async function upsertDeclaredCondition(
  exec: Executor,
  journeyId: string,
  answers: ConditionAnswers,
  now: Date,
): Promise<void> {
  const defined = Object.fromEntries(
    Object.entries(answers).filter(([, value]) => value !== undefined),
  );
  await exec
    .insert(declaredCondition)
    .values({
      journeyId,
      ...defined,
      retainUntil: new Date(now.getTime() + DECLARED_ANSWER_RETENTION_DAYS * MS_PER_DAY),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: declaredCondition.journeyId,
      set: { ...defined, updatedAt: now },
    });
}
