import { and, eq, isNull } from 'drizzle-orm';

import { findJourneyParties } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Executor } from '../../db/client';
import { journey, type Journey } from '../../db/schema';
import type { Deps } from '../../deps';
import { arrivalPrompt } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * Asks the Traveller whether they have arrived, at the effective arrival time.
 *
 * The Journey stays `underway`: only a reply or the Monitor closes it, so this
 * job writes `arrival_prompt_sent_at` and nothing else. Safety invariant 3: that
 * column is claimed with a conditional update on its own null, so a second run
 * claims nothing and asks nothing. Invariant 2: the claim and the question
 * commit together.
 */

const MS_PER_MINUTE = 60_000;

/**
 * Takes the one arrival prompt a Journey gets. Returns `undefined` when the
 * Journey has moved on or another run already has it.
 *
 * It belongs in `repo/journey.ts` beside `transitionJourney`; it is here because
 * this agent does not own that file. It writes no state column, so invariant 4
 * is untouched.
 */
async function claimArrivalPrompt(
  exec: Executor,
  journeyId: string,
  now: Date,
): Promise<Journey | undefined> {
  const [row] = await exec
    .update(journey)
    .set({ arrivalPromptSentAt: now, updatedAt: now })
    .where(
      and(
        eq(journey.id, journeyId),
        eq(journey.state, 'underway'),
        isNull(journey.arrivalPromptSentAt),
      ),
    )
    .returning();

  return row;
}

export async function runArrivalPrompt(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['arrival.prompt'].parse(payload);
  const log = deps.log.child({ journeyId });
  const now = deps.clock.now();

  const parties = await findJourneyParties(deps.db, journeyId);
  if (!parties) {
    // Invariant 1: never swallow. A job for a Journey that does not exist, or
    // one whose Company or people are missing, is a bug.
    throw new Error(`arrival.prompt: journey ${journeyId} does not exist, or is missing its people`);
  }

  const current = parties.journey;
  if (current.state !== 'underway') {
    log.debug('arrival.prompt: the Journey is no longer underway', { state: current.state });
    return;
  }
  if (current.arrivalPromptSentAt) {
    log.debug('arrival.prompt: the Traveller has already been asked');
    return;
  }
  if (!current.destination) {
    throw new Error(`arrival.prompt: journey ${journeyId} has no destination`);
  }
  const { destination } = current;

  const result = await deps.db.transaction(async (tx) => {
    const claimed = await claimArrivalPrompt(tx, journeyId, now);
    if (!claimed) return undefined;

    const queued = await insertOutbound(
      tx,
      {
        companyId: current.companyId,
        personId: current.travellerId,
        journeyId,
        purpose: 'arrival_prompt',
        body: arrivalPrompt({ destination }),
        dedupeKey: `arrival_prompt:${journeyId}`,
      },
      now,
    );
    return { queued };
  });

  if (!result) {
    log.debug('arrival.prompt: another run claimed the prompt');
    return;
  }

  if (result.queued) {
    await deps.enqueue('message.send', { messageId: result.queued.id });
  } else {
    log.warn('arrival.prompt: the prompt was already queued');
  }

  await deps.enqueue(
    'arrival.alert',
    { journeyId },
    {
      startAfter: new Date(now.getTime() + deps.config.arrivalAlertWaitMin * MS_PER_MINUTE),
      singletonKey: `arrival.alert:${journeyId}`,
    },
  );

  log.info('arrival prompt sent', { destination });
}
