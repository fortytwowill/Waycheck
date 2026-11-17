import { claimArrivalMark } from '../../db/repo/journey';
import { insertOutbound } from '../../db/repo/message-log';
import type { Deps } from '../../deps';
import { monitorAlertNotArrived } from '../../domain/messages';
import { arrivalRoundKey, dueArrival } from '../../domain/schedule';
import { QUEUE_PAYLOADS } from '../queues';
import { loadUnderwayJourney } from '../job-guards';
import { MS_PER_MINUTE } from '../../clock';

/**
 * Tells the Monitor to call when an arrival prompt went unanswered for
 * `ARRIVAL_ALERT_WAIT_MIN`.
 *
 * Safety invariant 3: `arrival_alert_sent_at` is claimed with a conditional
 * update on its own null, so this job alerts once however often it runs, and the
 * dedupe key stops a second alert even if the Traveller's `NO` already produced
 * one. Invariant 2: the claim and the alert commit together.
 */

export async function runArrivalAlert(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['arrival.alert'].parse(payload);
  const log = deps.log.child({ journeyId });
  const now = deps.clock.now();

  const parties = await loadUnderwayJourney(deps, 'arrival.alert', log, journeyId);
  if (!parties) return;
  const { journey: current, company, traveller } = parties;
  if (current.arrivalAlertSentAt) {
    log.debug('arrival.alert: the Monitor has already been alerted');
    return;
  }
  // An Arrival Extension resets the prompt, so an alert job left over from an
  // earlier round must not fire before the new prompt has had its wait.
  const waitMs = deps.config.arrivalAlertWaitMin * MS_PER_MINUTE;
  if (!current.arrivalPromptSentAt || now.getTime() < current.arrivalPromptSentAt.getTime() + waitMs) {
    log.debug('arrival.alert: not due yet; a later round is scheduled');
    return;
  }
  if (!current.destination) {
    throw new Error(`arrival.alert: journey ${journeyId} has no destination`);
  }
  const { destination } = current;
  const expectedAt = dueArrival(current);

  const result = await deps.db.transaction(async (tx) => {
    const claimed = await claimArrivalMark(tx, journeyId, 'alert', current.extensionCount, now);
    if (!claimed) return undefined;

    const queued = await insertOutbound(
      tx,
      {
        companyId: current.companyId,
        personId: current.monitorId,
        journeyId,
        purpose: 'monitor_alert_not_arrived',
        body: monitorAlertNotArrived({
          travellerName: traveller.name,
          travellerPhone: traveller.phone,
          destination,
          expectedAt,
          zone: company.timeZone,
        }),
        dedupeKey: arrivalRoundKey('monitor_alert_not_arrived', journeyId, current.extensionCount),
      },
      now,
    );
    return { queued };
  });

  if (!result) {
    log.debug('arrival.alert: another run claimed the alert');
    return;
  }

  if (result.queued) {
    await deps.enqueue('message.send', { messageId: result.queued.id });
  } else {
    // The Traveller's `NO` already queued this alert under the same dedupe key.
    log.warn('arrival.alert: the Monitor alert was already queued');
  }

  log.warn('arrival not confirmed; the Monitor has been alerted', {
    monitorId: current.monitorId,
    destination,
  });
}
