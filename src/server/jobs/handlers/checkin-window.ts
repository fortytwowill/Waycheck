import { claimVoiceCall, findById, findJourneyParties } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * Closes a Check-in's SMS reply window, T1 in `SPEC.md` "Escalation ladders".
 *
 * A Check-in still `prompted` when this runs went unanswered by text, so the
 * next rung is the Voice Confirmation: an automated call asking for a keypress
 * (`GLOSSARY.md`). The Monitor is **not** alerted here. That is T2's job, in
 * `checkin-voice-window.ts`, once the call has also gone unanswered.
 *
 * Invariant 3: `claimVoiceCall` is a conditional update, so an `OK` arriving at
 * the same instant wins and this job places no call, and a job running twice
 * places one. Invariant 2: the claim and the call's `message_log` row commit
 * together.
 */

const MS_PER_MINUTE = 60_000;

export async function runCheckInWindow(deps: Deps, payload: unknown): Promise<void> {
  const { checkInId } = QUEUE_PAYLOADS['checkin.window'].parse(payload);
  const log = deps.log.child({ checkInId });
  const now = deps.clock.now();

  const current = await findById(deps.db, checkInId);
  if (!current) {
    // Invariant 1: never swallow. A job for a row that does not exist is a bug.
    throw new Error(`checkin.window: check_in ${checkInId} does not exist`);
  }

  if (current.state !== 'prompted') {
    // Answered, already flagged, or never prompted. Nothing is owed either way.
    log.debug('checkin.window: the Check-in is not awaiting a reply', { state: current.state });
    return;
  }

  const parties = await findJourneyParties(deps.db, current.journeyId);
  if (!parties) {
    throw new Error(
      `checkin.window: journey ${current.journeyId} is missing its Company, Traveller or Monitor`,
    );
  }

  const { journey } = parties;
  if (journey.state !== 'underway') {
    // The Journey answered or closed after the prompt went out: this stale
    // check-in is history. Calling for a keypress, or flagging it and paging
    // the Monitor, would be an alert about somebody who is already safe.
    log.debug('checkin.window: the Journey is no longer underway', { state: journey.state });
    return;
  }

  const queued = await deps.db.transaction(async (tx) => {
    const claimed = await claimVoiceCall(tx, current.id, now);
    if (!claimed) {
      return undefined;
    }

    // The words are not in this row: the provider fetches them from
    // `/api/voice/script` when the call connects, which is where the keypress
    // is gathered. The body is what the log and the console show.
    return insertOutbound(
      tx,
      {
        companyId: journey.companyId,
        personId: journey.travellerId,
        journeyId: journey.id,
        purpose: 'checkin_voice_prompt',
        body: `Voice Confirmation for check-in ${String(current.seq)}.`,
        dedupeKey: `checkin_voice_prompt:${current.id}`,
        channel: 'voice',
      },
      now,
    );
  });

  if (!queued) {
    log.debug('checkin.window: the Voice Confirmation was already placed');
    return;
  }

  await deps.enqueue('message.send', { messageId: queued.id });
  await deps.enqueue(
    'checkin.voice.window',
    { checkInId: current.id },
    {
      startAfter: new Date(now.getTime() + deps.config.voiceReplyWindowMin * MS_PER_MINUTE),
      singletonKey: `checkin.voice.window:${current.id}`,
    },
  );

  log.warn('check-in not answered by text; placing the Voice Confirmation', {
    journeyId: journey.id,
    seq: current.seq,
    messageId: queued.id,
  });
}
