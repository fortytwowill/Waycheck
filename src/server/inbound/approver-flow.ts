import { decideApproval } from '../approval-flow';
import { findPendingApprovalAskedOf } from '../db/repo/approval';
import { findArrivalExtensionById } from '../db/repo/arrival-extension';
import { findJourneyParties } from '../db/repo/journey';
import type { Executor } from '../db/client';
import { linkInboundToJourney } from '../db/repo/message-log';
import type { Company, Person } from '../db/schema';
import type { Deps } from '../deps';
import { approvalAnswerAck, approvalReprompt } from '../domain/messages';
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
  const extension = await findArrivalExtensionById(exec, pending.arrivalExtensionId);
  if (!parties || !extension) {
    throw new Error(`approval ${pending.id} lost its Journey or extension`);
  }
  const base = {
    travellerName: parties.traveller.name,
    newArrival: extension.newArrival,
    zone: company.timeZone,
  };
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
      approvalAnswerAck({ ...base, approved, monitorName: parties.monitor.name }),
      `approval_answer_ack:${pending.id}`,
    );
  } else {
    await send('approval_reprompt', approvalReprompt(base), `approval_reprompt:${input.inboundId}`);
  }
  return true;
}
