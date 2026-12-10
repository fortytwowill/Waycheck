import { findById as findCheckInById } from '../db/repo/check-in';
import { findOpenIncident } from '../db/repo/incident';
import { findJourneyParties, type JourneyParties } from '../db/repo/journey';
import type { CheckIn, CheckInState } from '../db/schema';
import type { Deps } from '../deps';
import type { Logger } from '../log';
import type { QueueName } from './queues';

/**
 * What every timer job asks before it acts, written once.
 *
 * Safety invariant 3: a job re-reads the row and exits quietly when the state
 * has moved on. Correctness comes from that check, never from cancelling a job
 * (`docs/BACKEND.md`, rules for every handler): an alert about a Journey that
 * arrived or closed would page a Monitor about somebody who is already safe.
 *
 * Safety invariant 1: a row that does not exist, or a Journey missing its
 * Company or people, is a bug, so it throws and the failure is on the record.
 *
 * An open Incident pauses every timer for its Journey (`docs/adr/0015`). Both
 * guards below are the only entry to those jobs, so the pause lives here once.
 */

/**
 * The Check-in a job acts on and its Journey's people, or `undefined` when
 * nothing is owed: the Check-in is no longer in `awaiting`, the Journey is no
 * longer underway, or an Incident has paused it.
 */
export async function loadCheckInForJob(
  deps: Deps,
  job: QueueName,
  log: Logger,
  checkInId: string,
  awaiting: CheckInState,
): Promise<{ readonly current: CheckIn; readonly parties: JourneyParties } | undefined> {
  const current = await findCheckInById(deps.db, checkInId);
  if (!current) {
    throw new Error(`${job}: check_in ${checkInId} does not exist`);
  }

  if (current.state !== awaiting) {
    log.debug(`${job}: the Check-in is no longer ${awaiting}`, { state: current.state });
    return undefined;
  }

  const parties = await findJourneyParties(deps.db, current.journeyId);
  if (!parties) {
    throw new Error(
      `${job}: journey ${current.journeyId} is missing its Company, Traveller or Monitor`,
    );
  }

  if (parties.journey.state !== 'underway') {
    log.debug(`${job}: the Journey is no longer underway`, { state: parties.journey.state });
    return undefined;
  }

  if (await findOpenIncident(deps.db, current.journeyId)) {
    log.debug(`${job}: paused by an open Incident`);
    return undefined;
  }

  return { current, parties };
}

/** A Journey's people while it is underway and not paused by an Incident, or `undefined` when it is not. */
export async function loadUnderwayJourney(
  deps: Deps,
  job: QueueName,
  log: Logger,
  journeyId: string,
): Promise<JourneyParties | undefined> {
  const parties = await findJourneyParties(deps.db, journeyId);
  if (!parties) {
    throw new Error(`${job}: journey ${journeyId} does not exist, or is missing its people`);
  }

  if (parties.journey.state !== 'underway') {
    log.debug(`${job}: the Journey is no longer underway`, { state: parties.journey.state });
    return undefined;
  }

  if (await findOpenIncident(deps.db, journeyId)) {
    log.debug(`${job}: paused by an open Incident`);
    return undefined;
  }

  return parties;
}
