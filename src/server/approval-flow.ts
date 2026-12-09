import type { Executor } from './db/client';
import {
  findDepartureApproval,
  findPendingApprovalForJourney,
  insertPendingApproval,
  markAsked,
  transitionApproval,
} from './db/repo/approval';
import { findArrivalExtensionById } from './db/repo/arrival-extension';
import { findJourneyParties, transitionJourney, type JourneyParties } from './db/repo/journey';
import { findList, type ListEntry } from './db/repo/person';
import { findSourceCheck } from './db/repo/source-check';
import type {
  Approval,
  ArrivalExtension,
  DenialCause,
  Journey,
  JourneyState,
  Person,
} from './db/schema';
import { findConsoleUserName } from './console/access';
import { RISK_SCORE_THRESHOLD_DEFAULT, type Config } from './config';
import {
  daylightVerdict,
  daylightWindow,
  departureApprovalReasons,
  formatReasons,
  parseReasons,
  type ApprovalReason,
} from './domain/departure-approval';
import {
  approvalRequest,
  departureApproved,
  departureApprovalRequest,
  departureApprovalRequested,
  departureDenied,
  monitorAlertExtensionDenied,
  monitorExtensionApproved,
  type ApprovalReasonsInput,
} from './domain/messages';
import { SourceCheckResultSchema, type SourceCheckResult } from './domain/source-check';
import type { PendingJob } from './jobs/queues';
import type { Logger } from './log';
import { queueText } from './outbox';
import { addMinutes } from './clock';

/**
 * Approval of an Arrival Extension that raised the Risk Score above the
 * threshold, or of a Journey whose drive falls outside daylight, raises a
 * reason, or has poor phone coverage (SPEC.md Journey lifecycle 4). An extension
 * has already applied, so monitoring never lapses; a departure Approval holds the
 * Journey at `ready` until it is decided.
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

/** What an Approval is about: an Arrival Extension, or a departure with the reasons it needs one. */
export type ApprovalSubject =
  | { readonly kind: 'extension'; readonly extension: ArrivalExtension }
  | {
      readonly kind: 'departure';
      readonly departureAt: Date;
      readonly arrivalAt: Date;
      readonly reasons: readonly ApprovalReason[];
    };

export interface DepartureRequest {
  readonly departure: Date;
  readonly arrival: Date;
  readonly reasons: readonly ApprovalReason[];
}

export async function approvalSubject(exec: Executor, approval: Approval): Promise<ApprovalSubject> {
  if (approval.arrivalExtensionId) {
    const extension = await findArrivalExtensionById(exec, approval.arrivalExtensionId);
    if (!extension) throw new Error(`approval ${approval.id} lost its extension`);
    return { kind: 'extension', extension };
  }
  if (!approval.departureAt || !approval.arrivalAt || !approval.reasons) {
    throw new Error(`approval ${approval.id} is neither an extension nor a departure`);
  }
  return {
    kind: 'departure',
    departureAt: approval.departureAt,
    arrivalAt: approval.arrivalAt,
    reasons: parseReasons(approval.reasons),
  };
}

/** The Journey state in which an Approval is still wanted: `underway` for an extension, `ready` before departure. */
export function liveJourneyState(approval: Approval): JourneyState {
  return approval.arrivalExtensionId ? 'underway' : 'ready';
}

/** The sun times stored for the Journey, or undefined until its source check is saved. */
export async function daylightOf(
  exec: Executor,
  journeyId: string,
): Promise<SourceCheckResult['daylight'] | undefined> {
  const stored = await findSourceCheck(exec, journeyId);
  return stored ? SourceCheckResultSchema.parse(stored.result).daylight : undefined;
}

/** The reasons this Journey needs Approval, if it departed and arrived at these times under this daylight. */
export function reasonsToApprove(
  journey: Pick<Journey, 'riskScore' | 'phoneCoverage'>,
  daylight: SourceCheckResult['daylight'],
  times: { readonly departure: Date; readonly arrival: Date },
): ApprovalReason[] {
  return departureApprovalReasons({
    riskScore: journey.riskScore,
    threshold: RISK_SCORE_THRESHOLD_DEFAULT,
    phoneCoverage: journey.phoneCoverage,
    daylight: daylightVerdict({ ...times, daylight }),
  });
}

/** The facts the reason wording names, read from the Journey as it stands. */
async function reasonsInput(
  exec: Executor,
  journey: Journey,
  zone: string,
  reasons: readonly ApprovalReason[],
): Promise<ApprovalReasonsInput> {
  const daylight = await daylightOf(exec, journey.id);
  return {
    reasons,
    riskScore: journey.riskScore,
    window: daylight ? daylightWindow(daylight) : null,
    zone,
  };
}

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

/**
 * Opens the Journey's one departure Approval, tells the Traveller, and asks the
 * top Approver. With no Approver it is denied at once. Returns the existing row
 * when one is already open, so a second source check cannot open another.
 */
export async function requestDepartureApproval(
  ctx: ApprovalContext,
  journey: Journey,
  request: DepartureRequest,
): Promise<Approval> {
  const existing = await findDepartureApproval(ctx.exec, journey.id);
  if (existing) return existing;

  const approval = await insertPendingApproval(
    ctx.exec,
    {
      companyId: journey.companyId,
      journeyId: journey.id,
      departureAt: request.departure,
      arrivalAt: request.arrival,
      reasons: formatReasons(request.reasons),
    },
    ctx.now,
  );
  const [first] = await findList(ctx.exec, journey.companyId, 'approver');
  if (!first) {
    return decideApproval(ctx, approval, { approved: false, by: null, cause: 'no_approver' });
  }

  const zone = await journeyZone(ctx.exec, journey.id);
  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: journey.companyId,
      personId: journey.travellerId,
      journeyId: journey.id,
      purpose: 'departure_approval_requested',
      body: departureApprovalRequested({
        ...(await reasonsInput(ctx.exec, journey, zone, request.reasons)),
        approverName: first.name,
      }),
      dedupeKey: `departure_approval_requested:${approval.id}`,
    },
    ctx.now,
  );
  return (await askApprover(ctx, approval, first)) ?? approval;
}

async function journeyZone(exec: Executor, journeyId: string): Promise<string> {
  const parties = await findJourneyParties(exec, journeyId);
  if (!parties) throw new Error(`Journey ${journeyId} does not exist`);
  return parties.company.timeZone;
}

/** The text an Approver is asked: the extension, or the departure with its reasons. */
async function requestBody(
  ctx: ApprovalContext,
  parties: JourneyParties,
  subject: ApprovalSubject,
): Promise<string> {
  if (subject.kind === 'departure') {
    return departureApprovalRequest({
      ...(await reasonsInput(ctx.exec, parties.journey, parties.company.timeZone, subject.reasons)),
      travellerName: parties.traveller.name,
      startPoint: parties.journey.startPoint ?? 'their start',
      destination: parties.journey.destination ?? 'their destination',
      departure: subject.departureAt,
      arrival: subject.arrivalAt,
    });
  }
  const requesterName = await findConsoleUserName(ctx.exec, subject.extension.requestedByUserId);
  return approvalRequest({
    requesterName,
    travellerName: parties.traveller.name,
    destination: parties.journey.destination ?? 'their destination',
    newArrival: subject.extension.newArrival,
    riskScore: subject.extension.riskScoreAfter,
    threshold: RISK_SCORE_THRESHOLD_DEFAULT,
    reason: subject.extension.reason,
    zone: parties.company.timeZone,
  });
}

/** Texts one Approver and arms the timeout that moves on to the next. */
export async function askApprover(
  ctx: ApprovalContext,
  approval: Approval,
  entry: ListEntry,
): Promise<Approval | undefined> {
  const parties = await findJourneyParties(ctx.exec, approval.journeyId);
  if (!parties) throw new Error(`approval ${approval.id} lost its Journey`);
  const subject = await approvalSubject(ctx.exec, approval);
  const asked = await markAsked(
    ctx.exec,
    approval,
    { personId: entry.personId, position: entry.position },
    ctx.now,
  );
  if (!asked) return undefined;

  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: approval.companyId,
      personId: entry.personId,
      journeyId: approval.journeyId,
      purpose: 'approval_request',
      body: await requestBody(ctx, parties, subject),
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

/** Records the outcome and tells the people it concerns. */
export async function decideApproval(
  ctx: ApprovalContext,
  approval: Approval,
  decision: ApprovalDecision,
): Promise<Approval> {
  const parties = await findJourneyParties(ctx.exec, approval.journeyId);
  if (!parties) throw new Error(`approval ${approval.id} lost its Journey`);
  const subject = await approvalSubject(ctx.exec, approval);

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

  if (subject.kind === 'extension') {
    await tellMonitorOfExtension(ctx, decided, parties, subject.extension, decision);
  } else {
    await tellTravellerOfDeparture(ctx, decided, parties, subject.reasons, decision);
  }
  return decided;
}

async function tellMonitorOfExtension(
  ctx: ApprovalContext,
  approval: Approval,
  parties: JourneyParties,
  extension: ArrivalExtension,
  decision: ApprovalDecision,
): Promise<void> {
  const zone = parties.company.timeZone;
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
}

/**
 * A departure Approval is decided by the Traveller's own text, so the Traveller is
 * told. A denial cancels the Journey; the Monitor is not texted about it.
 */
async function tellTravellerOfDeparture(
  ctx: ApprovalContext,
  approval: Approval,
  parties: JourneyParties,
  reasons: readonly ApprovalReason[],
  decision: ApprovalDecision,
): Promise<void> {
  const { journey } = parties;
  const input = await reasonsInput(ctx.exec, journey, parties.company.timeZone, reasons);
  if (decision.approved) {
    await queueText(
      ctx.exec,
      ctx.jobs,
      {
        companyId: approval.companyId,
        personId: journey.travellerId,
        journeyId: journey.id,
        purpose: 'departure_approved',
        body: departureApproved({
          approverName: decision.by.name,
          destination: journey.destination ?? 'your destination',
        }),
        dedupeKey: `departure_approved:${approval.id}`,
      },
      ctx.now,
    );
    ctx.log.info('departure approved', { approvalId: approval.id, journeyId: journey.id });
    return;
  }

  await transitionJourney(ctx.exec, journey, 'cancelled', { closeReason: 'approval_denied' }, ctx.now);
  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: approval.companyId,
      personId: journey.travellerId,
      journeyId: journey.id,
      purpose: 'journey_cancelled',
      body: departureDenied(input),
      dedupeKey: `departure_denied:${approval.id}`,
    },
    ctx.now,
  );
  ctx.log.warn('departure not approved', {
    approvalId: approval.id,
    journeyId: journey.id,
    cause: decision.cause,
  });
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
