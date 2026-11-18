import type { Executor } from './db/client';
import {
  findPendingApprovalForJourney,
  insertPendingApproval,
  markAsked,
  transitionApproval,
} from './db/repo/approval';
import { findArrivalExtensionById } from './db/repo/arrival-extension';
import { findJourneyParties } from './db/repo/journey';
import { findList, type ListEntry } from './db/repo/person';
import type { Approval, ArrivalExtension, DenialCause, Person } from './db/schema';
import { findConsoleUserName } from './console/access';
import { RISK_SCORE_THRESHOLD_DEFAULT, type Config } from './config';
import {
  approvalRequest,
  monitorAlertExtensionDenied,
  monitorExtensionApproved,
} from './domain/messages';
import type { PendingJob } from './jobs/queues';
import type { Logger } from './log';
import { queueText } from './outbox';
import { addMinutes } from './clock';

/**
 * Approval of an Arrival Extension that raised the Risk Score above the
 * threshold. The extension has already applied, so monitoring never lapses; this
 * only decides who is told and what the record says.
 *
 * Every function runs inside the caller's transaction and only collects jobs
 * (safety invariant 2): the caller enqueues them after the commit.
 */

export interface ApprovalContext {
  readonly exec: Executor;
  readonly jobs: PendingJob[];
  readonly now: Date;
  readonly config: Config;
  readonly log: Logger;
}

export type ApprovalDecision =
  | { readonly approved: true; readonly by: Person }
  | { readonly approved: false; readonly by: Person | null; readonly cause: DenialCause };

/** Opens an Approval for a fresh extension and asks the top Approver, or denies it when there is none. */
export async function requestApproval(
  ctx: ApprovalContext,
  extension: ArrivalExtension,
  companyId: string,
): Promise<Approval> {
  const approval = await insertPendingApproval(
    ctx.exec,
    { companyId, journeyId: extension.journeyId, arrivalExtensionId: extension.id },
    ctx.now,
  );
  const [first] = await findList(ctx.exec, companyId, 'approver');
  if (!first) {
    return decideApproval(ctx, approval, { approved: false, by: null, cause: 'no_approver' });
  }
  return (await askApprover(ctx, approval, first)) ?? approval;
}

/** Texts one Approver and arms the timeout that moves on to the next. */
export async function askApprover(
  ctx: ApprovalContext,
  approval: Approval,
  entry: ListEntry,
): Promise<Approval | undefined> {
  const parties = await findJourneyParties(ctx.exec, approval.journeyId);
  const extension = await findArrivalExtensionById(ctx.exec, approval.arrivalExtensionId);
  if (!parties || !extension) {
    throw new Error(`approval ${approval.id} lost its Journey or extension`);
  }
  const asked = await markAsked(
    ctx.exec,
    approval,
    { personId: entry.personId, position: entry.position },
    ctx.now,
  );
  if (!asked) return undefined;

  const requesterName = await findConsoleUserName(ctx.exec, extension.requestedByUserId);
  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: approval.companyId,
      personId: entry.personId,
      journeyId: approval.journeyId,
      purpose: 'approval_request',
      body: approvalRequest({
        requesterName,
        travellerName: parties.traveller.name,
        destination: parties.journey.destination ?? 'their destination',
        newArrival: extension.newArrival,
        riskScore: extension.riskScoreAfter,
        threshold: RISK_SCORE_THRESHOLD_DEFAULT,
        reason: extension.reason,
        zone: parties.company.timeZone,
      }),
      dedupeKey: `approval_request:${approval.id}:p${entry.position}`,
    },
    ctx.now,
  );
  ctx.jobs.push({
    queue: 'approval.timeout',
    payload: { approvalId: approval.id, position: entry.position },
    options: {
      startAfter: addMinutes(ctx.now, ctx.config.approvalTimeoutMin),
      singletonKey: `approval.timeout:${approval.id}:${entry.position}`,
    },
  });
  return asked;
}

/** Records the outcome and tells the Journey's Monitor. */
export async function decideApproval(
  ctx: ApprovalContext,
  approval: Approval,
  decision: ApprovalDecision,
): Promise<Approval> {
  const parties = await findJourneyParties(ctx.exec, approval.journeyId);
  const extension = await findArrivalExtensionById(ctx.exec, approval.arrivalExtensionId);
  if (!parties || !extension) {
    throw new Error(`approval ${approval.id} lost its Journey or extension`);
  }
  const zone = parties.company.timeZone;

  const decided = decision.approved
    ? await transitionApproval(
        ctx.exec,
        approval,
        'approved',
        { decidedByPersonId: decision.by.id },
        ctx.now,
      )
    : await transitionApproval(
        ctx.exec,
        approval,
        'denied',
        { decidedByPersonId: decision.by?.id ?? null, denialCause: decision.cause },
        ctx.now,
      );

  if (decision.approved) {
    await queueText(
      ctx.exec,
      ctx.jobs,
      {
        companyId: approval.companyId,
        personId: parties.journey.monitorId,
        journeyId: approval.journeyId,
        purpose: 'monitor_extension_approved',
        body: monitorExtensionApproved({
          approverName: decision.by.name,
          travellerName: parties.traveller.name,
          newArrival: extension.newArrival,
          zone,
        }),
        dedupeKey: `monitor_extension_approved:${approval.id}`,
      },
      ctx.now,
    );
    ctx.log.info('arrival extension approved', { approvalId: approval.id, journeyId: approval.journeyId });
  } else {
    await queueText(
      ctx.exec,
      ctx.jobs,
      {
        companyId: approval.companyId,
        personId: parties.journey.monitorId,
        journeyId: approval.journeyId,
        purpose: 'monitor_alert_extension_denied',
        body: monitorAlertExtensionDenied({
          cause: decision.cause,
          approverName: decision.by?.name ?? null,
          travellerName: parties.traveller.name,
          travellerPhone: parties.traveller.phone,
          newArrival: extension.newArrival,
          zone,
        }),
        dedupeKey: `monitor_alert_extension_denied:${approval.id}`,
      },
      ctx.now,
    );
    ctx.log.warn('arrival extension not approved', {
      approvalId: approval.id,
      journeyId: approval.journeyId,
      cause: decision.cause,
    });
  }
  return decided;
}

/** A Journey that closes while an Approval is open has nothing left to approve. */
export async function withdrawPendingApproval(
  exec: Executor,
  journeyId: string,
  now: Date,
): Promise<void> {
  const pending = await findPendingApprovalForJourney(exec, journeyId);
  if (pending) await transitionApproval(exec, pending, 'withdrawn', {}, now);
}
