import { and, eq, sql } from 'drizzle-orm';
import { systemClock } from '../src/server/clock';
import { getDb } from '../src/server/db/client';
import {
  authMember,
  authOrganization,
  authUser,
  company,
  fallback,
  person,
} from '../src/server/db/schema';

/**
 * Idempotent seed: one Company, one Monitor, one Traveller and one Fallback, per
 * the table in docs/DATABASE.md. Upserts on the unique keys, so running it twice
 * leaves exactly those rows rather than more.
 *
 * The phone numbers are fictional (the reserved +1403555010x range) and are the
 * only numbers the slice may be pointed at.
 */

const COMPANY = {
  name: 'Test Co',
  timeZone: 'America/Edmonton',
  smsNumber: '+14035550100',
} as const;

const MONITOR = {
  name: 'Morgan Monitor',
  phone: '+14035550102',
} as const;

const TRAVELLER = {
  name: 'Taylor Traveller',
  phone: '+14035550101',
} as const;

/** Position 1 in the Company's Fallback list: tried after the Monitor. */
const FALLBACK = {
  name: 'Frankie Fallback',
  phone: '+14035550103',
} as const;

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is required. Copy .env.example to .env.');
  }

  const { db, close } = getDb(url);

  try {
    const [seededCompany] = await db
      .insert(company)
      .values(COMPANY)
      .onConflictDoUpdate({
        target: company.smsNumber,
        set: { name: COMPANY.name, timeZone: COMPANY.timeZone },
      })
      .returning();

    if (!seededCompany) {
      throw new Error('Seed failed: the Company upsert returned no row.');
    }

    for (const [role, who] of [
      ['monitor', MONITOR],
      ['traveller', TRAVELLER],
      ['monitor', FALLBACK],
    ] as const) {
      await db
        .insert(person)
        .values({
          companyId: seededCompany.id,
          name: who.name,
          phone: who.phone,
          role,
          consent: 'granted',
        })
        .onConflictDoUpdate({
          target: [person.companyId, person.phone],
          set: {
            name: who.name,
            role,
            consent: 'granted',
            updatedAt: sql`now()`,
          },
        });
    }

    // The Console's identity bootstrap (`docs/adr/0004`): the organization
    // shares the Company's UUID, and two sign-in identities wait for their
    // first magic link — the owner-admin and the Monitor. Sign in with either
    // email and the Console opens with that role. Idempotent by email.
    const now = systemClock.now();
    await db
      .insert(authOrganization)
      .values({
        id: seededCompany.id,
        name: COMPANY.name,
        slug: 'test-co',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: authOrganization.id });

    const consoleUsers = [
      { id: 'auth-owner-test-co', email: 'owner@example.com', name: 'Test Co Owner', role: 'owner' },
      { id: 'auth-monitor-test-co', email: 'monitor@example.com', name: MONITOR.name, role: 'monitor' },
    ] as const;
    for (const who of consoleUsers) {
      await db
        .insert(authUser)
        .values({
          id: who.id,
          name: who.name,
          email: who.email,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: authUser.email });

      await db
        .insert(authMember)
        .values({
          id: `member-${who.id}`,
          organizationId: seededCompany.id,
          userId: who.id,
          role: who.role,
          createdAt: now,
        })
        .onConflictDoNothing({ target: [authMember.organizationId, authMember.userId] });
    }

    // The Fallback list, so the escalation ladder has somebody to try after the
    // Monitor. Nothing manages this list until the Settings page lands, so the
    // seed is the only way to populate it.
    const [fallbackPerson] = await db
      .select({ id: person.id })
      .from(person)
      .where(and(eq(person.companyId, seededCompany.id), eq(person.phone, FALLBACK.phone)));

    if (!fallbackPerson) {
      throw new Error('Seed failed: the Fallback person was not found after upsert.');
    }

    await db
      .insert(fallback)
      .values({ companyId: seededCompany.id, personId: fallbackPerson.id, position: 1 })
      .onConflictDoUpdate({
        target: [fallback.companyId, fallback.position],
        set: { personId: fallbackPerson.id, updatedAt: sql`now()` },
      });

    const counts = await db.execute<{ companies: string; people: string }>(sql`
      select
        (select count(*) from ${company}) as companies,
        (select count(*) from ${person}) as people
    `);

    const row = counts[0];
    console.log(
      `Seeded Company "${COMPANY.name}" (${COMPANY.timeZone}). ` +
        `Rows now: ${row?.companies ?? '?'} company, ${row?.people ?? '?'} person.`,
    );
  } finally {
    await close();
  }
}

await main();
