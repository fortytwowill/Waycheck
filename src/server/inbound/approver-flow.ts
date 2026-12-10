import { approvalSubject, decideApproval, type ApprovalSubject } from '../approval-flow';
import { findPendingApprovalAskedOf } from '../db/repo/approval';
import { findJourneyParties, type JourneyParties } from '../db/repo/journey';
import type { Executor } from '../db/client';
import { linkInboundToJourney } from '../db/repo/message-log';
import type { Company, Person } from '../db/schema';
import type { Deps } from '../deps';
import {
  approvalAnswerAck,
  approvalReprompt,
  departureApprovalAnswerAck,
  departureApprovalReprompt,
} from '../domain/messages';
import { classifyReply } from '../domain/reply';
import type { PendingJob } from '../jobs/queues';
import { queueText } from '../outbox';

/**
 * An Approver's text. The only thing it can mean is YES or NO to the Approval
 * they were asked about; anything else earns one reminder of the question.
 * Returns false when no Approval is waiting on this person.
 */
export async function routeApproverText(input: {
  readonly deps: Deps;
  readonly exec: Executor;
  readonly company: Company;
  readonly approver: Person;
  readonly body: string;
  readonly inboundId: string;
  readonly now: Date;
  readonly jobs: PendingJob[];
}): Promise<boolean> {
  const { deps, exec, company, approver, now, jobs } = input;
  const pending = await findPendingApprovalAskedOf(exec, company.id, approver.id);
  if (!pending) return false;

  await linkInboundToJourney(exec, input.inboundId, pending.journeyId, now);

  const parties = await findJourneyParties(exec, pending.journeyId);
  if (!parties) throw new Error(`approval ${pending.id} lost its Journey`);
  const subject = await approvalSubject(exec, pending);
  const ctx = { exec, jobs, now, config: deps.config, log: deps.log };
  const send = (purpose: string, body: string, dedupeKey: string) =>
    queueText(
      exec,
      jobs,
      {
        companyId: company.id,
        personId: approver.id,
        journeyId: pending.journeyId,
        purpose,
        body,
        dedupeKey,
      },
      now,
    );

  const answer = classifyReply(input.body);
  if (answer === 'YES' || answer === 'NO') {
    const approved = answer === 'YES';
    await decideApproval(
      ctx,
      pending,
      approved ? { approved, by: approver } : { approved, by: approver, cause: 'approver_no' },
    );
    await send(
      'approval_answer_ack',
      ackBody(subject, parties, company.timeZone, approved),
      `approval_answer_ack:${pending.id}`,
    );
  } else {
    await send(
      'approval_reprompt',
      repromptBody(subject, parties, company.timeZone),
      `approval_reprompt:${input.inboundId}`,
    );
  }
  return true;
}

function ackBody(
  subject: ApprovalSubject,
  parties: JourneyParties,
  zone: string,
  approved: boolean,
): string {
  if (subject.kind === 'departure') {
    return departureApprovalAnswerAck({ approved, travellerName: parties.traveller.name });
  }
  return approvalAnswerAck({
    approved,
    travellerName: parties.traveller.name,
    newArrival: subject.extension.newArrival,
    zone,
    monitorName: parties.monitor.name,
  });
}

function repromptBody(subject: ApprovalSubject, parties: JourneyParties, zone: string): string {
  if (subject.kind === 'departure') {
    return departureApprovalReprompt({ travellerName: parties.traveller.name });
  }
  return approvalReprompt({
    travellerName: parties.traveller.name,
    newArrival: subject.extension.newArrival,
    zone,
  });
}
