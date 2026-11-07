import { findById, findJourneyParties, transitionCheckIn } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { monitorAlertMissedCheckIn } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * T2 in the Check-in ladder, `SPEC.md` "Escalation ladders": no keypress on the
 * Voice Confirmation within T2, so the Monitor is alerted and calls.
 *
 * This is the last rung for a Check-in. A Check-in still `prompted` when this
 * runs has been texted and called, and nobody has answered either, so it is
 * flagged. It stays flagged until the Traveller confirms or the Monitor closes
 * it (`GLOSSARY.md`, "Flagged Check-in").
 *
 * Invariant 3: the move to `flagged` is conditional on the state we read, so an
 * `OK` or a keypress landing at the same instant wins and this job exits.
 * Invariant 2: the flag and the alert commit together.
 */
export async function runCheckInVoiceWindow(deps: Deps, payload: unknown): Promise<void> {
  const { checkInId } = QUEUE_PAYLOADS['checkin.voice.window'].parse(payload);
  const log = deps.log.child({ checkInId });
  const now = deps.clock.now();

  const current = await findById(deps.db, checkInId);
  if (!current) {
    // Invariant 1: never swallow. A job for a row that does not exist is a bug.
    throw new Error(`checkin.voice.window: check_in ${checkInId} does not exist`);
  }

  if (current.state !== 'prompted') {
    // Answered by text or keypress, or already flagged. Nothing is owed.
    log.debug('checkin.voice.window: the Check-in is not awaiting an answer', {
      state: current.state,
    });
    return;
  }

  const parties = await findJourneyParties(deps.db, current.journeyId);
  if (!parties) {
    throw new Error(
      `checkin.voice.window: journey ${current.journeyId} is missing its Company, Traveller or Monitor`,
    );
  }

  const { journey, company, traveller } = parties;
  if (journey.state !== 'underway') {
    // Same reason as checkin.window: a Journey that arrived or closed before
    // T2 ran is safe, and paging the Monitor about it would be noise that
    // trains everybody to ignore alerts.
    log.debug('checkin.voice.window: the Journey is no longer underway', {
      state: journey.state,
    });
    return;
  }
  const { startPoint, destination } = journey;
  if (!startPoint || !destination) {
    // A Journey cannot reach `underway` without both, so this is a bug rather
    // than a case to paper over with a vaguer alert.
    throw new Error(
      `checkin.voice.window: journey ${journey.id} has no start point or destination`,
    );
  }

  const queued = await deps.db.transaction(async (tx) => {
    await transitionCheckIn(tx, current, 'flagged', { flagAlertedAt: now }, now);
    return insertOutbound(
      tx,
      {
        companyId: journey.companyId,
        personId: journey.monitorId,
        journeyId: journey.id,
        purpose: 'monitor_alert_missed_checkin',
        body: monitorAlertMissedCheckIn({
          travellerName: traveller.name,
          travellerPhone: traveller.phone,
          sequence: current.seq,
          startPoint,
          destination,
          dueAt: current.dueAt,
          zone: company.timeZone,
        }),
        dedupeKey: `monitor_alert_missed_checkin:${current.id}`,
      },
      now,
    );
  });

  if (queued) {
    await deps.enqueue('message.send', { messageId: queued.id });
  } else {
    log.warn('checkin.voice.window: the Monitor alert was already queued', {
      journeyId: journey.id,
    });
  }

  log.warn('check-in missed by text and by call; the Monitor has been alerted', {
    journeyId: journey.id,
    seq: current.seq,
    monitorId: journey.monitorId,
  });
}
