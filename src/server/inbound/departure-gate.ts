import { daylightOf, reasonsToApprove, requestDepartureApproval } from '../approval-flow';
import { findDepartureApproval } from '../db/repo/approval';
import type { Journey } from '../db/schema';
import { startRefusedApprovalPending, startRefusedChecksPending } from '../domain/messages';
import { effectiveArrival } from '../domain/schedule';
import { reply, type FlowContext } from './flow-context';

/**
 * The daylight and Approval checks START must pass (SPEC.md Journey lifecycle 4).
 * Returns true when START may proceed. Otherwise the Traveller has been told why,
 * and the Journey stays `ready`.
 */
export async function departureGate(
  ctx: FlowContext,
  active: Journey,
  planned: { readonly plannedDeparture: Date; readonly expectedArrival: Date },
): Promise<boolean> {
  const departure = await findDepartureApproval(ctx.exec, active.id);
  if (departure?.state === 'approved') return true;
  if (departure?.state === 'pending') {
    await reply(ctx, 'start_refused_approval_pending', startRefusedApprovalPending(), active.id);
    return false;
  }

  const daylight = await daylightOf(ctx.exec, active.id);
  if (!daylight) {
    await reply(ctx, 'start_refused_checks_pending', startRefusedChecksPending(), active.id);
    return false;
  }

  // A late START moves the moment the drive begins, so the reasons are judged from now.
  const arrival = effectiveArrival(ctx.now, planned.plannedDeparture, planned.expectedArrival);
  const reasons = reasonsToApprove(active, daylight, { departure: ctx.now, arrival });
  if (reasons.length === 0) return true;

  await requestDepartureApproval(
    { exec: ctx.exec, jobs: ctx.jobs, now: ctx.now, config: ctx.deps.config, log: ctx.deps.log },
    active,
    { departure: ctx.now, arrival, reasons },
  );
  return false;
}
