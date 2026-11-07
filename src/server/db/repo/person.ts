import { and, asc, eq, notExists, sql } from 'drizzle-orm';

import type { Executor } from '../client';
import { company, fallback, person, type Company, type Person } from '../schema';

/** Queries against `company` and `person`. No business rules. */

/** One entry in a Company's Fallback list. */
export interface FallbackPerson {
  /** 1-based, as stored. Position 0 is the Journey's own Monitor. */
  readonly position: number;
  readonly personId: string;
  readonly name: string;
  readonly phone: string;
}

/**
 * The Company whose number a Traveller texted. Absent means the text arrived at
 * a number Waycheck does not serve, which invariant 8 answers with silence.
 */
export async function findCompanyBySmsNumber(
  exec: Executor,
  smsNumber: string,
): Promise<Company | undefined> {
  const [row] = await exec.select().from(company).where(eq(company.smsNumber, smsNumber));
  return row;
}

/** The enrolled person at this number, whatever their role or consent. */
export async function findPersonByPhone(
  exec: Executor,
  companyId: string,
  phone: string,
): Promise<Person | undefined> {
  const [row] = await exec
    .select()
    .from(person)
    .where(and(eq(person.companyId, companyId), eq(person.phone, phone)));
  return row;
}

/**
 * A Company with no Monitor, or more than one, cannot be served: there would be
 * nobody to alert, or no way to choose. Both are configuration faults, so this
 * throws rather than guessing.
 *
 * Choosing a Monitor per Traveller is a later issue; the slice has one.
 */
export class MonitorNotUniqueError extends Error {
  override readonly name = 'MonitorNotUniqueError';

  constructor(
    readonly companyId: string,
    readonly found: number,
  ) {
    super(`Company ${companyId} has ${found} Monitors; exactly one is required`);
  }
}

export async function findSoleMonitor(exec: Executor, companyId: string): Promise<Person> {
  const rows = await exec
    .select()
    .from(person)
    .where(
      and(
        eq(person.companyId, companyId),
        eq(person.role, 'monitor'),
        // A Fallback holds the monitor role plus a row in the fallback list
        // (GLOSSARY.md). They are not the Monitor, and every Company with a
        // configured Fallback has one of them.
        notExists(
          exec.select({ one: fallback.id }).from(fallback).where(eq(fallback.personId, person.id)),
        ),
      ),
    );

  const [monitor] = rows;
  if (rows.length !== 1 || !monitor) {
    throw new MonitorNotUniqueError(companyId, rows.length);
  }
  return monitor;
}

/** A Company's Fallback list, in order. Empty when none is configured. */
export async function findFallbacks(
  exec: Executor,
  companyId: string,
): Promise<readonly FallbackPerson[]> {
  return exec
    .select({
      position: fallback.position,
      personId: person.id,
      name: person.name,
      phone: person.phone,
    })
    .from(fallback)
    .innerJoin(person, eq(person.id, fallback.personId))
    .where(eq(fallback.companyId, companyId))
    .orderBy(asc(fallback.position));
}

/**
 * The Fallback at a position, or `undefined` when the list is shorter than that.
 *
 * Read by position rather than by walking the list, so a Fallback added or
 * removed mid-escalation cannot shift which person an in-flight ladder meant.
 */
export async function findFallbackAt(
  exec: Executor,
  companyId: string,
  position: number,
): Promise<FallbackPerson | undefined> {
  const [row] = await exec
    .select({
      position: fallback.position,
      personId: person.id,
      name: person.name,
      phone: person.phone,
    })
    .from(fallback)
    .innerJoin(person, eq(person.id, fallback.personId))
    .where(and(eq(fallback.companyId, companyId), eq(fallback.position, position)));

  return row;
}

/**
 * Appends a person to the Company's Fallback list at the first free position.
 * The fallback row and its position are one write (invariant 2 logic applied
 * to configuration: the list never shows a gap mid-write).
 */
export async function appendFallback(
  exec: Executor,
  companyId: string,
  personId: string,
): Promise<void> {
  const [row] = await exec
    .select({ max: sql<number>`coalesce(max(${fallback.position}), 0)::int` })
    .from(fallback)
    .where(eq(fallback.companyId, companyId));
  const next = (row?.max ?? 0) + 1;
  await exec
    .insert(fallback)
    .values({ companyId, personId, position: next })
    .onConflictDoUpdate({
      target: [fallback.companyId, fallback.position],
      set: { personId, updatedAt: sql`now()` },
    });
}

/** Removes a person from the Fallback list and closes the gap left behind. */
export async function removeFallback(exec: Executor, companyId: string, personId: string): Promise<void> {
  const rows = await exec
    .select({ position: fallback.position })
    .from(fallback)
    .innerJoin(person, eq(person.id, fallback.personId))
    .where(and(eq(fallback.companyId, companyId), eq(person.id, personId)));
  if (rows.length === 0) return;

  await exec
    .delete(fallback)
    .where(and(eq(fallback.companyId, companyId), eq(fallback.personId, personId)));

  // Close the gap: rewrite positions 1..n in the surviving order.
  const remaining = await exec
    .select({ id: fallback.id, position: fallback.position })
    .from(fallback)
    .where(eq(fallback.companyId, companyId))
    .orderBy(asc(fallback.position));
  let next = 1;
  for (const row of remaining) {
    if (row.position !== next) {
      await exec.update(fallback).set({ position: next }).where(eq(fallback.id, row.id));
    }
    next += 1;
  }
}

/**
 * Rewrites the whole list order (the Settings page's up/down buttons).
 * Two-phase: positions are flipped negative first, so the unique
 * (companyId, position) index never rejects a swap mid-write.
 */
export async function reorderFallbacks(
  exec: Executor,
  companyId: string,
  orderedPersonIds: readonly string[],
): Promise<void> {
  // Two-phase with a large offset: the table checks position > 0, so
  // negatives are illegal — shuffle rows to a high band first, then settle.
  const OFFSET = 1_000_000;
  let scratch = OFFSET;
  for (const personId of orderedPersonIds) {
    await exec
      .update(fallback)
      .set({ position: scratch })
      .where(and(eq(fallback.companyId, companyId), eq(fallback.personId, personId)));
    scratch += 1;
  }
  let position = 1;
  for (const personId of orderedPersonIds) {
    await exec
      .update(fallback)
      .set({ position })
      .where(and(eq(fallback.companyId, companyId), eq(fallback.personId, personId)));
    position += 1;
  }
}
