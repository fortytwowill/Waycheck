import { sql } from 'drizzle-orm';

import { addMinutes, type Clock } from '../clock';
import type { Config } from '../config';
import type { Database } from '../db/client';
import {
  claimAdminNotice,
  closeOutage,
  countOverdueJobs,
  findOpenOutage,
  findUnderwayJourneys,
  openOutage,
  readBeat,
  recordBeat,
  WATCHDOG_PROCESS,
  WORKER_PROCESS,
  type UnderwayJourney,
} from '../db/repo/watchdog';
import type { Outage } from '../db/schema';
import {
  degradedModeMonitor,
  degradedModeTraveller,
  degradedModeEmail,
  monitoringRestoredEmail,
  monitoringRestored,
} from '../domain/messages';
import { assessHealth, formatReasons, type HealthVerdict } from '../domain/health';
import type { MessageGateway } from '../gateway/message-gateway';
import type { EmailBody } from '../domain/messages';
import type { Mailer } from '../mail/mailer';
import { sendToAll } from '../mail/send-to-all';
import { listAdminEmails } from '../db/repo/console-member';
import type { Logger } from '../log';
import { sendDirect } from './send-direct';

/**
 * One Watchdog cycle: measure, decide, then act.
 *
 * The Watchdog does not use pg-boss and does not use the outbox. Both are what
 * it is watching, so a Watchdog that queued its own alerts would be silent in
 * exactly the failure it exists to catch
 * (`docs/adr/0006-independent-watchdog-and-fail-closed.md`).
 *
 * This runs in `src/watchdog.ts`, a fourth process started independently of the
 * worker. Keeping the cycle here, with its ports injected, means the whole of
 * Degraded Mode is driven from a test without a timer or a second process.
 */

export interface WatchdogDeps {
  readonly db: Database;
  readonly clock: Clock;
  readonly log: Logger;
  /** The Watchdog's own gateway instance, never the worker's. */
  readonly gateway: MessageGateway;
  /** Emails the Admins about Degraded Mode and its recovery. */
  readonly mailer: Mailer;
  readonly config: Config;
  /**
   * Pings the external dead-man URL. Injected so a test makes no network call,
   * and so the process decides what a ping is.
   */
  readonly pingDeadman: (url: string) => Promise<void>;
}

/** Whether a trivial query reaches Postgres. Everything else depends on it. */
async function databaseAnswers(deps: WatchdogDeps): Promise<boolean> {
  try {
    await deps.db.execute(sql`select 1`);
    return true;
  } catch (error: unknown) {
    // Invariant 1: the Watchdog's own failure is never silent.
    deps.log.error('watchdog: the database did not answer', { error });
    return false;
  }
}

/**
 * Texts the Traveller and the Monitor of every Journey underway.
 *
 * The dedupe key carries the outage id, so this is safe to call on every cycle
 * of a long outage: the second call sends nothing. A Journey that starts after
 * the outage opened cannot exist, because START is refused while it is open.
 */
async function announceDegraded(
  deps: WatchdogDeps,
  episode: Outage,
  journeys: readonly UnderwayJourney[],
  now: Date,
): Promise<number> {
  let sent = 0;

  for (const row of journeys) {
    sent += await sendDirect(
      deps,
      {
        companyId: row.companyId,
        personId: row.travellerId,
        journeyId: row.journeyId,
        purpose: 'degraded_mode_traveller',
        body: degradedModeTraveller({ monitorPhone: row.monitorPhone }),
        fromPhone: row.companySmsNumber,
        toPhone: row.travellerPhone,
        dedupeKey: `degraded_mode_traveller:${episode.id}:${row.journeyId}`,
      },
      now,
    );

    sent += await sendDirect(
      deps,
      {
        companyId: row.companyId,
        personId: row.monitorId,
        journeyId: row.journeyId,
        purpose: 'degraded_mode_monitor',
        body: degradedModeMonitor({
          travellerName: row.travellerName,
          travellerPhone: row.travellerPhone,
        }),
        fromPhone: row.companySmsNumber,
        toPhone: row.monitorPhone,
        dedupeKey: `degraded_mode_monitor:${episode.id}:${row.journeyId}`,
      },
      now,
    );
  }

  return sent;
}

/** The second text `SPEC.md` Reliability 4 requires, once service returns. */
async function announceRestored(
  deps: WatchdogDeps,
  episode: Outage,
  journeys: readonly UnderwayJourney[],
  now: Date,
): Promise<number> {
  let sent = 0;
  const body = monitoringRestored();

  for (const row of journeys) {
    sent += await sendDirect(
      deps,
      {
        companyId: row.companyId,
        personId: row.travellerId,
        journeyId: row.journeyId,
        purpose: 'monitoring_restored_traveller',
        body,
        fromPhone: row.companySmsNumber,
        toPhone: row.travellerPhone,
        dedupeKey: `monitoring_restored_traveller:${episode.id}:${row.journeyId}`,
      },
      now,
    );

    sent += await sendDirect(
      deps,
      {
        companyId: row.companyId,
        personId: row.monitorId,
        journeyId: row.journeyId,
        purpose: 'monitoring_restored_monitor',
        body,
        fromPhone: row.companySmsNumber,
        toPhone: row.monitorPhone,
        dedupeKey: `monitoring_restored_monitor:${episode.id}:${row.journeyId}`,
      },
      now,
    );
  }

  return sent;
}

/**
 * Emails every Admin. An empty list is logged: a Degraded Mode nobody was told
 * about is the silence this process exists to prevent.
 */
async function emailAdmins(
  deps: WatchdogDeps,
  outageId: string,
  email: EmailBody,
  what: string,
): Promise<void> {
  const recipients = await listAdminEmails(deps.db, null);
  if (recipients.length === 0) {
    deps.log.error(`watchdog: ${what} has no Admin to email`, { outageId });
    return;
  }
  await sendToAll(deps, recipients, email, what, { outageId });
}

/**
 * Runs one cycle and returns what it found, so the caller can log or test it.
 *
 * A cycle never throws for an unhealthy system: being unhealthy is the case it
 * handles. It throws only when the Watchdog itself cannot do its job, which the
 * process turns into a non-zero exit so a supervisor restarts it.
 */
export async function runWatchdogCycle(deps: WatchdogDeps): Promise<HealthVerdict> {
  const now = deps.clock.now();
  const databaseUp = await databaseAnswers(deps);

  if (!databaseUp) {
    // Nothing can be recorded or sent: both need the database. The dead-man URL
    // is deliberately not pinged, so the outside witness raises the alarm.
    return assessHealth({
      databaseUp: false,
      workerBeatAt: null,
      overdueJobs: 0,
      now,
      staleAfterSec: deps.config.heartbeatStaleSec,
    });
  }

  // Recorded before anything else can fail, so the Live Board can show when the
  // next check is due.
  await recordBeat(deps.db, WATCHDOG_PROCESS, now);

  const cutoff = addMinutes(now, -deps.config.jobOverdueGraceMin);
  const [workerBeatAt, overdueJobs] = await Promise.all([
    readBeat(deps.db, WORKER_PROCESS),
    countOverdueJobs(deps.db, cutoff),
  ]);

  const verdict = assessHealth({
    databaseUp,
    workerBeatAt,
    overdueJobs,
    now,
    staleAfterSec: deps.config.heartbeatStaleSec,
  });

  const open = await findOpenOutage(deps.db);

  if (!verdict.healthy) {
    const episode = open ?? (await openOutage(deps.db, formatReasons(verdict.reasons), now));
    const journeys = await findUnderwayJourneys(deps.db);
    const sent = await announceDegraded(deps, episode, journeys, now);
    if (await claimAdminNotice(deps.db, episode.id, now)) {
      await emailAdmins(
        deps,
        episode.id,
        degradedModeEmail({
          since: episode.startedAt,
          reasons: episode.reasons,
          journeysUnderway: journeys.length,
        }),
        'Degraded Mode',
      );
    }

    deps.log.warn('watchdog: Waycheck is in Degraded Mode', {
      outageId: episode.id,
      reasons: formatReasons(verdict.reasons),
      beatAgeMs: verdict.beatAgeMs,
      overdueJobs,
      journeysUnderway: journeys.length,
      textsSent: sent,
      newEpisode: open === undefined,
    });

    return verdict;
  }

  if (open) {
    const closed = await closeOutage(deps.db, open.id, now);
    if (closed) {
      const journeys = await findUnderwayJourneys(deps.db);
      const sent = await announceRestored(deps, closed, journeys, now);
      await emailAdmins(
        deps,
        closed.id,
        monitoringRestoredEmail({ startedAt: closed.startedAt, endedAt: now }),
        'monitoring restored',
      );
      deps.log.info('watchdog: monitoring is restored', {
        outageId: closed.id,
        startedAt: closed.startedAt.toISOString(),
        endedAt: now.toISOString(),
        textsSent: sent,
      });
    }
  }

  if (deps.config.deadmanUrl) {
    // A failed ping is not an outage of Waycheck: it means the outside witness
    // may now be blind, which is a warning, not a Degraded Mode.
    try {
      await deps.pingDeadman(deps.config.deadmanUrl);
    } catch (error: unknown) {
      deps.log.warn('watchdog: the dead-man ping failed', { error });
    }
  }

  deps.log.debug('watchdog: healthy', { beatAgeMs: verdict.beatAgeMs });
  return verdict;
}
