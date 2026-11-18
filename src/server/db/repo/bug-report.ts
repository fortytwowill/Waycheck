import { and, eq, gte, sql } from 'drizzle-orm';

import type { Executor } from '../client';
import { bugReport, type BugReport } from '../schema';
import { addMinutes } from '../../clock';

/** Queries against `bug_report`. No business rules. */

export interface NewBugReport {
  readonly description: string;
  readonly route: string;
  readonly userAgent: string | null;
  readonly screenshotBase64: string | null;
  readonly reporterUserId: string | null;
  readonly ipAddress: string;
}

export async function createBugReport(
  exec: Executor,
  values: NewBugReport,
  now: Date,
): Promise<BugReport> {
  const [row] = await exec
    .insert(bugReport)
    .values({ ...values, createdAt: now })
    .returning();
  if (!row) throw new Error('bug_report: the insert returned no row');
  return row;
}

/** How many reports this IP filed inside the rate window ending at `windowEnd`. */
export async function countRecentByIp(
  exec: Executor,
  ipAddress: string,
  windowEnd: Date,
  windowMin: number,
): Promise<number> {
  const windowStart = addMinutes(windowEnd, -windowMin);
  const [row] = await exec
    .select({ count: sql<number>`count(*)::int` })
    .from(bugReport)
    .where(and(eq(bugReport.ipAddress, ipAddress), gte(bugReport.createdAt, windowStart)));
  return row?.count ?? 0;
}
