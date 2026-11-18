import { transitionCheckIn } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { monitorAlertMissedCheckIn } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';
import { loadCheckInForJob } from '../job-guards';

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

  const loaded = await loadCheckInForJob(deps, 'checkin.voice.window', log, checkInId, 'prompted');
  if (!loaded) return;
  const {
    current,
    parties: { journey, company, traveller },
  } = loaded;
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
