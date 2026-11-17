import { transitionCheckIn } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { checkInPrompt } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';
import { loadCheckInForJob } from '../job-guards';
import { addMinutes } from '../../clock';

/**
 * Asks a Traveller for one Check-in, at its due time.
 *
 * Safety invariant 3: the Check-in is re-read and the move to `prompted` is a
 * conditional update, so a second run of this job finds the row already prompted
 * and sends nothing. Invariant 2: that move and the prompt it announces commit
 * together, so a crash can never leave a prompted Check-in nobody was asked
 * about, or a text with no Check-in behind it.
 */

export async function runCheckInPrompt(deps: Deps, payload: unknown): Promise<void> {
  const { checkInId } = QUEUE_PAYLOADS['checkin.prompt'].parse(payload);
  const log = deps.log.child({ checkInId });
  const now = deps.clock.now();

  const loaded = await loadCheckInForJob(deps, 'checkin.prompt', log, checkInId, 'scheduled');
  if (!loaded) return;
  const {
    current,
    parties: { journey },
  } = loaded;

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
      startAfter: addMinutes(now, deps.config.checkInReplyWindowMin),
      singletonKey: `checkin.window:${checkInId}`,
    },
  );

  log.info('check-in prompted', {
    journeyId: journey.id,
    seq: current.seq,
    total: current.total,
  });
}
