import { and, eq, isNull } from 'drizzle-orm';

import { assertIncidentTransition } from '../../domain/transitions';
import type { IncidentType } from '../../domain/incident';
import type { Executor } from '../client';
import { incident, type Incident } from '../schema';

/**
 * Queries against `incident`, plus the one function allowed to write
 * `incident.state`. Safety invariant 4: `resolveIncident` checks the edge table
 * before it writes.
 */

export type IncidentResolution = 'resumed' | 'closed' | 'arrived';

/** A resolve that lost the race: the Incident was no longer open. Thrown so no caller acts on stale state. */
export class StaleIncidentError extends Error {
  override readonly name = 'StaleIncidentError';

  constructor(readonly incidentId: string) {
    super(`Incident ${incidentId} is no longer open`);
  }
}

export async function findOpenIncident(exec: Executor, journeyId: string): Promise<Incident | undefined> {
  const [row] = await exec
    .select()
    .from(incident)
    .where(and(eq(incident.journeyId, journeyId), eq(incident.state, 'open')));
  return row;
}

/**
 * Opens an Incident on a Journey. Undefined when one is already open: the partial
 * unique index refuses a second, and `onConflictDoNothing` turns that into "no row".
 */
export async function openIncident(
  exec: Executor,
  input: { readonly companyId: string; readonly journeyId: string },
  now: Date,
): Promise<Incident | undefined> {
  const [row] = await exec
    .insert(incident)
    .values({
      companyId: input.companyId,
      journeyId: input.journeyId,
      reportedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  return row;
}

/** Records what the Traveller said happened. Only while open and not yet given. */
export async function setIncidentType(
  exec: Executor,
  incidentId: string,
  type: IncidentType,
  now: Date,
): Promise<Incident | undefined> {
  const [row] = await exec
    .update(incident)
    .set({ type, updatedAt: now })
    .where(and(eq(incident.id, incidentId), eq(incident.state, 'open'), isNull(incident.type)))
    .returning();
  return row;
}

export interface IncidentResolvePatch {
  readonly resolution: IncidentResolution;
  readonly resolvedByUserId?: string;
  readonly note?: string;
}

/** Moves an open Incident to `resolved`. Conditional on it still being open. */
export async function resolveIncident(
  exec: Executor,
  current: Incident,
  patch: IncidentResolvePatch,
  now: Date,
): Promise<Incident> {
  assertIncidentTransition(current.state, 'resolved');

  const [row] = await exec
    .update(incident)
    .set({
      state: 'resolved',
      resolution: patch.resolution,
      resolvedByUserId: patch.resolvedByUserId,
      note: patch.note,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(and(eq(incident.id, current.id), eq(incident.state, current.state)))
    .returning();

  if (!row) throw new StaleIncidentError(current.id);
  return row;
}
