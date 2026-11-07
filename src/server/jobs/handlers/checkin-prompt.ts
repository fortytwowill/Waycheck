import { findById, findJourneyParties, transitionCheckIn } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { checkInPrompt } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * Asks a Traveller for one Check-in, at its due time.
 *
 * Safety invariant 3: the Check-in is re-read and the move to `prompted` is a
 * conditional update, so a second run of this job finds the row already prompted
 * and sends nothing. Invariant 2: that move and the prompt it announces commit
 * together, so a crash can never leave a prompted Check-in nobody was asked
 * about, or a text with no Check-in behind it.
 */

const MS_PER_MINUTE = 60_000;

export async function runCheckInPrompt(deps: Deps, payload: unknown): Promise<void> {
  const { checkInId } = QUEUE_PAYLOADS['checkin.prompt'].parse(payload);
  const log = deps.log.child({ checkInId });
  const now = deps.clock.now();

  const current = await findById(deps.db, checkInId);
  if (!current) {
    // Invariant 1: never swallow. A job for a row that does not exist is a bug,
    // and a throw leaves the failure on the record.
    throw new Error(`checkin.prompt: check_in ${checkInId} does not exist`);
  }

  if (current.state !== 'scheduled') {
    log.debug('checkin.prompt: the Check-in has already been prompted or answered', {
      state: current.state,
    });
    return;
  }

  const parties = await findJourneyParties(deps.db, current.journeyId);
  if (!parties) {
    throw new Error(
      `checkin.prompt: journey ${current.journeyId} is missing its Company, Traveller or Monitor`,
    );
  }

  const { journey } = parties;
  if (journey.state !== 'underway') {
    // Arrived, so nothing is owed. Correctness comes from this check rather than
    // from cancelling the job (docs/BACKEND.md, rules for every handler).
    log.debug('checkin.prompt: the Journey is no longer underway', {
      journeyId: journey.id,
      state: journey.state,
    });
    return;
  }

  const queued = await deps.db.transaction(async (tx) => {
    await transitionCheckIn(tx, current, 'prompted', { promptSentAt: now }, now);
    return insertOutbound(
      tx,
      {
        companyId: journey.companyId,
        personId: journey.travellerId,
        journeyId: journey.id,
        purpose: 'checkin_prompt',
        body: checkInPrompt({ sequence: current.seq, total: current.total }),
        dedupeKey: `checkin_prompt:${current.id}`,
      },
      now,
    );
  });

  if (queued) {
    await deps.enqueue('message.send', { messageId: queued.id });
  } else {
    // The dedupe key was already present: the prompt is queued, so only the
    // reply window still needs scheduling.
    log.warn('checkin.prompt: the prompt was already queued', { journeyId: journey.id });
  }

  await deps.enqueue(
    'checkin.window',
    { checkInId },
    {
      startAfter: new Date(now.getTime() + deps.config.checkInReplyWindowMin * MS_PER_MINUTE),
      singletonKey: `checkin.window:${checkInId}`,
    },
  );

  log.info('check-in prompted', {
    journeyId: journey.id,
    seq: current.seq,
    total: current.total,
  });
}
