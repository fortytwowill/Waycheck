import { and, eq, sql } from 'drizzle-orm';
import { assertLocalDatabaseTarget } from '../src/server/db/target';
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

/** Position 1 on the Monitor list: the Monitor. */
const MONITOR = {
  name: 'Morgan Monitor',
  phone: '+14035550102',
  email: 'monitor@example.com',
} as const;

const TRAVELLER = {
  name: 'Taylor Traveller',
  phone: '+14035550101',
  email: null,
} as const;

/** Position 2 on the Monitor list: the first Fallback. */
const FALLBACK = {
  name: 'Frankie Fallback',
  phone: '+14035550103',
  email: 'frankie@example.com',
} as const;

/** The Approver list's first position: who is asked about a departure or an extension. */
const APPROVER = {
  name: 'Avery Approver',
  phone: '+14035550104',
  email: 'approver@example.com',
} as const;

async function main(): Promise<void> {
  assertLocalDatabaseTarget('seed');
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
      ['approver', APPROVER],
    ] as const) {
      await db
        .insert(person)
        .values({
          companyId: seededCompany.id,
          name: who.name,
          phone: who.phone,
          email: who.email,
          role,
          consent: 'granted',
        })
        .onConflictDoUpdate({
          target: [person.companyId, person.phone],
          set: {
            name: who.name,
            email: who.email,
            role,
            consent: 'granted',
            updatedAt: sql`now()`,
          },
        });
    }

    // The Console's identity bootstrap (`docs/adr/0004`): the organization
    // shares the Company's UUID, and two sign-in identities wait for their
    // first magic link — the Admin and the Monitor. Sign in with either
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
      { id: 'auth-owner-test-co', email: 'owner@example.com', name: 'Test Co Admin', role: 'admin' },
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

    // The platform operator gets an Admin login to this Company, so the one
    // setting only they may change (the Watchdog interval) is reachable.
    const operatorEmail = process.env.OPERATOR_EMAIL?.trim().toLowerCase();
    if (operatorEmail) {
      // OPERATOR_EMAIL can change between seeds: move the existing operator row
      // to the new address (unless somebody already holds it), then insert if
      // none exists. Keyed on id, not email, so a re-seed never collides.
      await db
        .update(authUser)
        .set({ email: operatorEmail, updatedAt: now })
        .where(
          and(
            eq(authUser.id, 'auth-operator-test-co'),
            sql`not exists (select 1 from auth_user u where u.email = ${operatorEmail})`,
          ),
        );
      await db
        .insert(authUser)
        .values({
          id: 'auth-operator-test-co',
          name: 'Platform operator',
          email: operatorEmail,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      const [operator] = await db
        .select({ id: authUser.id })
        .from(authUser)
        .where(eq(authUser.email, operatorEmail));
      if (!operator) throw new Error('Seed failed: the operator user was not found after insert.');
      await db
        .insert(authMember)
        .values({
          id: `member-${operator.id}`,
          organizationId: seededCompany.id,
          userId: operator.id,
          role: 'admin',
          createdAt: now,
        })
        .onConflictDoNothing({ target: [authMember.organizationId, authMember.userId] });
    }

    // The Monitor list, so every new Journey has a Monitor and the escalation
    // ladder has somebody to try after them. Position 1 is the Monitor, position
    // 2 the first Fallback. `onConflictDoNothing` keeps an Admin's later order
    // across a re-seed.
    const listed = await db
      .select({ id: person.id, phone: person.phone })
      .from(person)
      .where(
        and(
          eq(person.companyId, seededCompany.id),
          sql`${person.phone} in (${MONITOR.phone}, ${FALLBACK.phone}, ${APPROVER.phone})`,
        ),
      );
    const morgan = listed.find((who) => who.phone === MONITOR.phone);
    const frankie = listed.find((who) => who.phone === FALLBACK.phone);
    const avery = listed.find((who) => who.phone === APPROVER.phone);

    if (!morgan || !frankie || !avery) {
      throw new Error('Seed failed: the Monitor, the Fallback or the Approver was not found after upsert.');
    }

    await db
      .insert(fallback)
      .values([
        { companyId: seededCompany.id, ladder: 'monitor', personId: morgan.id, position: 1 },
        { companyId: seededCompany.id, ladder: 'monitor', personId: frankie.id, position: 2 },
      ])
      .onConflictDoNothing();

    await db
      .insert(fallback)
      .values({ companyId: seededCompany.id, ladder: 'approver', personId: avery.id, position: 1 })
      .onConflictDoNothing();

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
