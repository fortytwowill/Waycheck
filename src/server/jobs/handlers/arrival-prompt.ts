import { claimArrivalMark } from '../../db/repo/journey';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { arrivalPrompt } from '../../domain/messages';
import { arrivalRoundKey, dueArrival } from '../../domain/schedule';
import { QUEUE_PAYLOADS } from '../queues';
import { loadUnderwayJourney } from '../job-guards';
import { addMinutes } from '../../clock';

/**
 * Asks the Traveller whether they have arrived, at the effective arrival time.
 *
 * The Journey stays `underway`: only a reply or the Monitor closes it, so this
 * job writes `arrival_prompt_sent_at` and nothing else. Safety invariant 3: that
 * column is claimed with a conditional update on its own null, so a second run
 * claims nothing and asks nothing. Invariant 2: the claim and the question
 * commit together.
 */

export async function runArrivalPrompt(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['arrival.prompt'].parse(payload);
  const log = deps.log.child({ journeyId });
  const now = deps.clock.now();

  const parties = await loadUnderwayJourney(deps, 'arrival.prompt', log, journeyId);
  if (!parties) return;
  const current = parties.journey;
  if (current.arrivalPromptSentAt) {
    log.debug('arrival.prompt: the Traveller has already been asked');
    return;
  }
  // A later Arrival Extension moved the due time: that round's own job asks.
  if (now.getTime() < dueArrival(current).getTime()) {
    log.debug('arrival.prompt: not due yet; a later round is scheduled');
    return;
  }
  if (!current.destination) {
    throw new Error(`arrival.prompt: journey ${journeyId} has no destination`);
  }
  const { destination } = current;

  const result = await deps.db.transaction(async (tx) => {
    const claimed = await claimArrivalMark(tx, journeyId, 'prompt', current.extensionCount, now);
    if (!claimed) return undefined;

    const queued = await insertOutbound(
      tx,
      {
        companyId: current.companyId,
        personId: current.travellerId,
        journeyId,
        purpose: 'arrival_prompt',
        body: arrivalPrompt({ destination }),
        dedupeKey: arrivalRoundKey('arrival_prompt', journeyId, current.extensionCount),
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
      startAfter: addMinutes(now, deps.config.arrivalAlertWaitMin),
        singletonKey: arrivalRoundKey('arrival.alert', journeyId, current.extensionCount),
    },
  );

  log.info('arrival prompt sent', { destination });
}
