import { MAX_BAD_INPUT } from '../config';
import {
  createDeclaring,
  findActiveByTraveller,
  transitionJourney,
  type JourneyPatch,
} from '../db/repo/journey';
import { findSoleMonitor } from '../db/repo/person';
import type { Journey } from '../db/schema';
import { answerStep, type DeclaredSoFar, type StepOutcome } from '../domain/declaration';
import {
  declarationBlocked,
  declarationQuestion,
  declarationSummary,
  idleHelp,
  journeyClosed,
} from '../domain/messages';
import { classifyReply } from '../domain/reply';
import { addMinutes, reply, type FlowContext } from './flow-context';
import { routeJourneyText } from './journey-flow';

/**
 * What happens to a Traveller's text while they are declaring a Journey, plus
 * the router that sends every other state to `journey-flow.ts`. Split from
 * `handleInbound` so neither file grows past the size this project allows.
 *
 * Everything here runs inside the caller's transaction and only *collects* jobs;
 * `handleInbound` enqueues them after the commit (safety invariant 2).
 */

function armIdleTimer(ctx: FlowContext, journeyId: string): void {
  ctx.jobs.push({
    queue: 'declaration.expire',
    payload: { journeyId },
    options: { startAfter: addMinutes(ctx.now, ctx.deps.config.declarationIdleMin) },
  });
}

/** The answers already on the row, in the shape the domain function expects. */
function declaredSoFar(row: Journey): DeclaredSoFar {
  return {
    startPoint: row.startPoint ?? undefined,
    destination: row.destination ?? undefined,
    departure: row.plannedDeparture ?? undefined,
    arrival: row.expectedArrival ?? undefined,
    handsFree: row.handsFree ?? undefined,
  };
}

function patchFrom(declared: DeclaredSoFar): JourneyPatch {
  return {
    startPoint: declared.startPoint,
    destination: declared.destination,
    plannedDeparture: declared.departure,
    expectedArrival: declared.arrival,
    handsFree: declared.handsFree,
  };
}

async function openDeclaration(ctx: FlowContext): Promise<void> {
  const monitor = await findSoleMonitor(ctx.exec, ctx.company.id);
  const opened = await createDeclaring(
    ctx.exec,
    { companyId: ctx.company.id, travellerId: ctx.traveller.id, monitorId: monitor.id },
    ctx.now,
  );

  await reply(ctx, 'declaration_question', declarationQuestion('start_point'), opened.id);
  armIdleTimer(ctx, opened.id);
}

/** A declaration that reached the last answer. Nothing is watched until START. */
async function makeReady(ctx: FlowContext, active: Journey, patch: JourneyPatch): Promise<void> {
  const ready = await transitionJourney(ctx.exec, active, 'ready', patch, ctx.now);

  if (!ready.plannedDeparture || !ready.expectedArrival || !ready.startPoint || !ready.destination) {
    // The declaration cannot complete without all four; reaching here would mean
    // a step was skipped, and a Journey with a hole in it must not be watched.
    throw new Error(`Journey ${ready.id} reached ready without a complete declaration`);
  }

  await reply(
    ctx,
    'declaration_summary',
    declarationSummary({
      startPoint: ready.startPoint,
      destination: ready.destination,
      departure: ready.plannedDeparture,
      arrival: ready.expectedArrival,
      zone: ctx.company.timeZone,
    }),
    ready.id,
  );

  ctx.jobs.push({
    queue: 'ready.expire',
    payload: { journeyId: ready.id },
    options: {
      startAfter: addMinutes(ready.plannedDeparture, ctx.deps.config.readyExpiryMin),
      singletonKey: ready.id,
    },
  });
}

async function acceptAnswer(
  ctx: FlowContext,
  active: Journey,
  outcome: Extract<StepOutcome, { kind: 'accepted' }>,
): Promise<void> {
  const patch: JourneyPatch = {
    ...patchFrom(outcome.declared),
    badInputCount: 0,
    lastInboundAt: ctx.now,
  };

  if (!outcome.nextStep) {
    await makeReady(ctx, active, patch);
    return;
  }

  const updated = await transitionJourney(
    ctx.exec,
    active,
    'declaring',
    { ...patch, declarationStep: outcome.nextStep },
    ctx.now,
  );
  await reply(ctx, 'declaration_question', declarationQuestion(outcome.nextStep), updated.id);
  armIdleTimer(ctx, updated.id);
}

/**
 * An answer Waycheck could not read. The strike count is what stops an endless
 * exchange with a phone that is answering something else.
 */
async function recordStrike(ctx: FlowContext, active: Journey, hint: string): Promise<void> {
  const badInputCount = active.badInputCount + 1;

  if (badInputCount >= MAX_BAD_INPUT) {
    await transitionJourney(
      ctx.exec,
      active,
      'cancelled',
      { badInputCount, closeReason: 'bad_input', lastInboundAt: ctx.now },
      ctx.now,
    );
    await reply(ctx, 'journey_cancelled', journeyClosed('bad_input'), active.id);
    return;
  }

  const updated = await transitionJourney(
    ctx.exec,
    active,
    'declaring',
    { badInputCount, lastInboundAt: ctx.now },
    ctx.now,
  );
  await reply(ctx, 'declaration_hint', hint, updated.id);
  armIdleTimer(ctx, updated.id);
}

async function closeJourney(
  ctx: FlowContext,
  active: Journey,
  purpose: 'journey_cancelled' | 'declaration_blocked',
  body: string,
  closeReason: 'traveller_cancelled' | 'no_hands_free',
): Promise<void> {
  await transitionJourney(
    ctx.exec,
    active,
    'cancelled',
    { closeReason, lastInboundAt: ctx.now },
    ctx.now,
  );
  await reply(ctx, purpose, body, active.id);
}

async function answerDeclaration(ctx: FlowContext, active: Journey): Promise<void> {
  const step = active.declarationStep;
  if (!step) {
    // The journey_declaring_has_step check constraint makes this unreachable.
    throw new Error(`Journey ${active.id} is declaring with no step`);
  }

  const outcome = answerStep(step, ctx.body, {
    now: ctx.now,
    zone: ctx.company.timeZone,
    declared: declaredSoFar(active),
  });

  switch (outcome.kind) {
    case 'accepted':
      await acceptAnswer(ctx, active, outcome);
      return;
    case 'blocked':
      await closeJourney(
        ctx,
        active,
        'declaration_blocked',
        declarationBlocked(outcome.reason),
        outcome.reason,
      );
      return;
    case 'invalid':
      await recordStrike(ctx, active, outcome.hint);
      return;
  }
}

/**
 * Routes one text from a consenting Traveller.
 *
 * During a declaration the text is read as the answer to the current question
 * and reply classification is skipped, except for CANCEL (docs/BACKEND.md:120).
 */
export async function routeTravellerText(ctx: FlowContext): Promise<void> {
  const active = await findActiveByTraveller(ctx.exec, ctx.traveller.id);
  const replyClass = classifyReply(ctx.body);

  if (!active) {
    if (replyClass === 'JOURNEY') {
      await openDeclaration(ctx);
      return;
    }
    await reply(ctx, 'idle_help', idleHelp());
    return;
  }

  if (replyClass === 'CANCEL' && (active.state === 'declaring' || active.state === 'ready')) {
    await closeJourney(
      ctx,
      active,
      'journey_cancelled',
      journeyClosed('traveller_cancelled'),
      'traveller_cancelled',
    );
    return;
  }

  if (active.state === 'declaring') {
    await answerDeclaration(ctx, active);
    return;
  }

  // START, OK, YES, NO and ARRIVED belong to the Journey loop.
  await routeJourneyText(ctx, active, replyClass);
}
