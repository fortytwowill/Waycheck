import { eq } from 'drizzle-orm';

import type { Executor } from '../client';
import { arrivalExtension, type ArrivalExtension } from '../schema';

/** Queries against `arrival_extension`. Append-only: rows are never updated. */

export interface NewArrivalExtension {
  readonly journeyId: string;
  readonly seq: number;
  readonly requestedByUserId: string;
  readonly previousArrival: Date;
  readonly newArrival: Date;
  readonly reason: string;
  readonly riskScoreBefore: number | null;
  readonly riskScoreAfter: number | null;
}

export async function insertArrivalExtension(
  exec: Executor,
  input: NewArrivalExtension,
  now: Date,
): Promise<ArrivalExtension> {
  const [row] = await exec
    .insert(arrivalExtension)
    .values({ ...input, createdAt: now })
    .returning();
  if (!row) throw new Error('insertArrivalExtension: the insert returned no row');
  return row;
}

export async function findArrivalExtensionById(
  exec: Executor,
  id: string,
): Promise<ArrivalExtension | undefined> {
  const [row] = await exec.select().from(arrivalExtension).where(eq(arrivalExtension.id, id));
  return row;
}
