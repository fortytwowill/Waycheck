import { findOpenIncident } from '../db/repo/incident';
import { answerIncidentType, reportIncident, resolveIncidentOnArrival } from './incident-flow';
import { departureGate } from './departure-gate';
import {
  createScheduled,
  findAwaitingReply,
  markReprompted,
  transitionCheckIn,
} from '../db/repo/check-in';
import { withdrawPendingApproval } from '../approval-flow';
import { transitionJourney } from '../db/repo/journey';
import { findMessagingHealth } from '../db/repo/messaging-health';
import { findPersonById } from '../db/repo/person';
import { findOpenOutage } from '../db/repo/watchdog';
import type { Journey, Person } from '../db/schema';
import {
  arrivalThanks,
  checkInNoneDue,
  checkInReprompt,
  monitorAlertNotArrived,
  monitorArrivalNotice,
  monitorWillCall,
  startConfirmation,
  startRefusedDegraded,
} from '../domain/messages';
import type { ReplyClass } from '../domain/reply';
import { arrivalRoundKey, checkInDueTimes, dueArrival, effectiveArrival } from '../domain/schedule';
import { queueText } from '../outbox';
import { reply, type FlowContext } from './flow-context';

/**
 * What a Traveller's text does to a Journey that is past its declaration: the
 * `START` that begins the watch, the `OK` that answers a Check-in, and the
 * `ARRIVED`, `YES` or `NO` that answers the arrival prompt.
 *
 * The declaration half is `declaration-flow.ts`. Both run inside
 * `handleInbound`'s transaction and only collect jobs (safety invariant 2).
 */

/**
 * The Monitor this Journey was declared with. Not read from the Company's list:
 * an Admin may have moved someone else to the top since, and the alert goes to
 * this person, so the Traveller must be told this person.
 */
async function journeyMonitor(ctx: FlowContext, active: Journey): Promise<Person> {
  const monitor = await findPersonById(ctx.exec, ctx.company.id, active.monitorId);
  if (!monitor) throw new Error(`Journey ${active.id} names a Monitor who does not exist`);
  return monitor;
}

/** A `ready` Journey has every declared value; reaching here without one is a bug. */
interface Declared {
  readonly startPoint: string;
  readonly destination: string;
  readonly plannedDeparture: Date;
  readonly expectedArrival: Date;
}

function declaredOrThrow(row: Journey): Declared {
  const { startPoint, destination, plannedDeparture, expectedArrival } = row;
  if (!startPoint || !destination || !plannedDeparture || !expectedArrival) {
    throw new Error(`Journey ${row.id} is past declaring with an incomplete declaration`);
  }
  return { startPoint, destination, plannedDeparture, expectedArrival };
}

/**
 * The checks START must pass before the watch begins. Each refusal tells the
 * Traveller why and leaves the Journey `ready`, so START works once it clears.
 */
async function startGatesOpen(ctx: FlowContext, active: Journey): Promise<boolean> {
  // Fail closed (docs/adr/0006 and SPEC.md Reliability 8). While an outage is
  // open the timers are not firing, so a Journey that started would be watched
  // by nobody while the Traveller believed otherwise. The Journey stays `ready`,
  // so START works as soon as monitoring is back.
  const outage = await findOpenOutage(ctx.exec);
  if (outage) {
    await reply(ctx, 'start_refused_degraded', startRefusedDegraded(), active.id);
    ctx.deps.log.warn('START refused: Waycheck is in Degraded Mode', {
      journeyId: active.id,
      outageId: outage.id,
    });
    return false;
  }

  // Same rule for a Company whose messaging check is failing: its texts would not
  // reach anyone, so a Journey started now would be watched by nobody.
  const health = await findMessagingHealth(ctx.exec, ctx.company.id);
  if (health && !health.ok) {
    await reply(ctx, 'start_refused_degraded', startRefusedDegraded(), active.id);
    ctx.deps.log.warn("START refused: the Company's messaging health check is failing", {
      journeyId: active.id,
      detail: health.detail,
    });
    return false;
  }

  return departureGate(ctx, active, declaredOrThrow(active));
}

/**
 * `START`: the moment someone begins watching. Sets `started_at`, creates the
 * Check-in schedule, arms every timer and confirms to the Traveller who their
 * Monitor is.
 *
 * A late `START` keeps the declared duration (docs/BACKEND.md "Check-in
 * schedule"), so the schedule is measured from now rather than from the
 * declared departure.
 */
async function startJourney(ctx: FlowContext, active: Journey): Promise<void> {
  if (!(await startGatesOpen(ctx, active))) return;

  const declared = declaredOrThrow(active);
  const arrival = effectiveArrival(ctx.now, declared.plannedDeparture, declared.expectedArrival);
  const dueTimes = checkInDueTimes(ctx.now, arrival);
  const monitor = await journeyMonitor(ctx, active);

  const underway = await transitionJourney(
    ctx.exec,
    active,
    'underway',
    { startedAt: ctx.now, lastInboundAt: ctx.now },
    ctx.now,
  );

  // `(journey_id, seq)` is unique, so a second START cannot double the schedule.
  const checkIns = await createScheduled(ctx.exec, underway.id, dueTimes, ctx.now);

  await reply(
    ctx,
    'start_confirmation',
    startConfirmation({
      checkInTimes: dueTimes,
      monitorName: monitor.name,
      monitorPhone: monitor.phone,
      zone: ctx.company.timeZone,
    }),
    underway.id,
  );

  for (const checkIn of checkIns) {
    ctx.jobs.push({
      queue: 'checkin.prompt',
      payload: { checkInId: checkIn.id },
      options: { startAfter: checkIn.dueAt, singletonKey: `checkin.prompt:${checkIn.id}` },
    });
  }

  ctx.jobs.push({
    queue: 'arrival.prompt',
    payload: { journeyId: underway.id },
    options: { startAfter: arrival, singletonKey: `arrival.prompt:${underway.id}` },
  });

  ctx.deps.log.info('journey started', {
    journeyId: underway.id,
    checkIns: checkIns.length,
    monitorId: underway.monitorId,
  });
}

/**
 * `OK`: the Check-in answer. A late `OK` on a `flagged` Check-in still confirms
 * and leaves `flag_alerted_at` in place, because the alert the Monitor already
 * received is part of the record.
 */
async function confirmCheckIn(ctx: FlowContext, active: Journey): Promise<void> {
  const awaiting = await findAwaitingReply(ctx.exec, active.id);

  if (!awaiting) {
    await reply(ctx, 'checkin_none_due', checkInNoneDue(), active.id);
    return;
  }

  const confirmed = await transitionCheckIn(
    ctx.exec,
    awaiting,
    'confirmed',
    { repliedAt: ctx.now },
    ctx.now,
  );

  // No reply is owed: the Traveller is driving, and the next prompt is the next
  // thing they need to read. docs/BACKEND.md lists no confirmation purpose.
  ctx.deps.log.info('check-in confirmed by the Traveller', {
    journeyId: active.id,
    checkInId: confirmed.id,
    seq: confirmed.seq,
    wasFlagged: awaiting.state === 'flagged',
  });
}

/** `ARRIVED`, or `YES` after the arrival prompt. The only way out of `underway`. */
async function markArrived(ctx: FlowContext, active: Journey): Promise<void> {
  const { destination } = declaredOrThrow(active);

  const arrived = await transitionJourney(
    ctx.exec,
    active,
    'arrived',
    { arrivedAt: ctx.now, closeReason: 'arrived', lastInboundAt: ctx.now },
    ctx.now,
  );

  await resolveIncidentOnArrival(ctx.exec, active.id, ctx.now);
  await reply(ctx, 'arrival_thanks', arrivalThanks({ destination }), arrived.id);
  await withdrawPendingApproval(ctx.exec, active.id, ctx.now);
  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: ctx.company.id,
      personId: active.monitorId,
      journeyId: active.id,
      purpose: 'monitor_arrival_notice',
      body: monitorArrivalNotice({
        travellerName: ctx.traveller.name,
        destination,
        arrivedAt: ctx.now,
        zone: ctx.company.timeZone,
      }),
      dedupeKey: `monitor_arrival_notice:${active.id}`,
    },
    ctx.now,
  );
  ctx.deps.log.info('journey arrived', { journeyId: arrived.id });
}

/**
 * `NO` to the arrival prompt. The Journey stays `underway`: only an arrival or
 * the Monitor closes it (docs/BACKEND.md:141). The Monitor is alerted under the
 * same dedupe key the `arrival.alert` job uses, so the two cannot both alert.
 */
async function reportNotArrived(ctx: FlowContext, active: Journey): Promise<void> {
  const declared = declaredOrThrow(active);
  const { startedAt } = active;
  if (!startedAt) {
    throw new Error(`Journey ${active.id} is underway with no started_at`);
  }
  const monitor = await journeyMonitor(ctx, active);

  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: ctx.company.id,
      personId: active.monitorId,
      journeyId: active.id,
      purpose: 'monitor_alert_not_arrived',
      body: monitorAlertNotArrived({
        travellerName: ctx.traveller.name,
        travellerPhone: ctx.traveller.phone,
        destination: declared.destination,
        expectedAt: dueArrival(active),
        zone: ctx.company.timeZone,
      }),
      dedupeKey: arrivalRoundKey('monitor_alert_not_arrived', active.id, active.extensionCount),
    },
    ctx.now,
  );

  await reply(ctx, 'monitor_will_call', monitorWillCall({ monitorName: monitor.name }), active.id);

  ctx.deps.log.warn('the Traveller has not arrived; the Monitor has been alerted', {
    journeyId: active.id,
    monitorId: active.monitorId,
  });
}

/**
 * A reply Waycheck could not read. One re-prompt while a Check-in is awaiting an
 * answer; a second unclear reply is ignored and counts as no reply
 * (docs/BACKEND.md:152), which leaves the window job to flag it.
 */
async function handleUnclear(
  ctx: FlowContext,
  active: Journey,
  replyClass: ReplyClass,
): Promise<void> {
  const awaiting = await findAwaitingReply(ctx.exec, active.id);

  if (awaiting?.state === 'prompted') {
    const claimed = await markReprompted(ctx.exec, awaiting.id, ctx.now);
    if (claimed) {
      await reply(ctx, 'checkin_reprompt', checkInReprompt(), active.id);
      return;
    }
  }

  // Invariant 1: the text was not acted on, so it leaves a record.
  ctx.deps.log.info('text not acted on: unclear reply with nothing awaiting it', {
    journeyId: active.id,
    state: active.state,
    replyClass,
  });
}

/**
 * Routes one text from a consenting Traveller whose Journey is `ready` or
 * `underway`. `declaring` is handled by `declaration-flow.ts`.
 */
export async function routeJourneyText(
  ctx: FlowContext,
  active: Journey,
  replyClass: ReplyClass,
): Promise<void> {
  if (active.state === 'ready') {
    if (replyClass === 'START') {
      await startJourney(ctx, active);
      return;
    }
    // Invariant 1: nothing is owed, but the text leaves a record. The summary
    // already told the Traveller to reply START or CANCEL.
    ctx.deps.log.info('text not acted on: a ready Journey answers only START or CANCEL', {
      journeyId: active.id,
      replyClass,
    });
    return;
  }

  if (replyClass === 'INCIDENT') {
    await reportIncident(ctx, active);
    return;
  }
  // A Traveller answering the Incident's kind; any other text falls through.
  const open = await findOpenIncident(ctx.exec, active.id);
  if (open && (await answerIncidentType(ctx, active, open))) return;

  switch (replyClass) {
    case 'OK':
      await confirmCheckIn(ctx, active);
      return;
    case 'ARRIVED':
      await markArrived(ctx, active);
      return;
    case 'YES':
      // `YES` means "arrived" only as an answer to the arrival prompt. Without
      // the prompt it is as unclear as any other word.
      if (active.arrivalPromptSentAt) {
        await markArrived(ctx, active);
        return;
      }
      await handleUnclear(ctx, active, replyClass);
      return;
    case 'NO':
      if (active.arrivalPromptSentAt) {
        await reportNotArrived(ctx, active);
        return;
      }
      await handleUnclear(ctx, active, replyClass);
      return;
    default:
      // JOURNEY, CANCEL, START and free text. A Journey underway is not
      // cancelled by text: closing it belongs to the Monitor, in the console
      // child issue.
      await handleUnclear(ctx, active, replyClass);
      return;
  }
}
