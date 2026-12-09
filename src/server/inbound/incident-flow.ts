import type { Executor } from '../db/client';
import { findOpenIncident, openIncident, resolveIncident, setIncidentType } from '../db/repo/incident';
import { findPersonById } from '../db/repo/person';
import type { Incident, Journey, Person } from '../db/schema';
import { INCIDENT_TYPE_LABEL, parseIncidentType } from '../domain/incident';
import {
  incidentAlreadyOpen,
  incidentTypeAck,
  incidentTypeQuestion,
  monitorAlertIncident,
} from '../domain/messages';
import { queueText } from '../outbox';
import { reply, type FlowContext } from './flow-context';

/**
 * The Traveller's side of an Incident (`docs/adr/0015`): `INCIDENT` opens one and
 * alerts the Monitor at once; the next reply can name its kind. Everything runs
 * inside `handleInbound`'s transaction and only collects jobs (safety invariant 2).
 */

async function monitorOf(ctx: FlowContext, active: Journey): Promise<Person> {
  const monitor = await findPersonById(ctx.exec, ctx.company.id, active.monitorId);
  if (!monitor) throw new Error(`Journey ${active.id} names a Monitor who does not exist`);
  return monitor;
}

/** A Journey underway has its places; a missing one is a bug, so it throws rather than texting a blank. */
function declaredPlace(place: string | null, journeyId: string): string {
  if (!place) throw new Error(`Journey ${journeyId} is underway without a place`);
  return place;
}

/** `INCIDENT` on an underway Journey: one open Incident, one Monitor alert, one question. */
export async function reportIncident(ctx: FlowContext, active: Journey): Promise<void> {
  const monitor = await monitorOf(ctx, active);
  const incident = await openIncident(ctx.exec, { companyId: ctx.company.id, journeyId: active.id }, ctx.now);

  if (!incident) {
    await reply(ctx, 'incident_already_open', incidentAlreadyOpen({ monitorName: monitor.name }), active.id);
    return;
  }

  await queueText(
    ctx.exec,
    ctx.jobs,
    {
      companyId: ctx.company.id,
      personId: active.monitorId,
      journeyId: active.id,
      purpose: 'monitor_alert_incident',
      body: monitorAlertIncident({
        travellerName: ctx.traveller.name,
        travellerPhone: ctx.traveller.phone,
        startPoint: declaredPlace(active.startPoint, active.id),
        destination: declaredPlace(active.destination, active.id),
      }),
      dedupeKey: `monitor_alert_incident:${incident.id}`,
    },
    ctx.now,
  );
  await reply(ctx, 'incident_type_question', incidentTypeQuestion({ monitorName: monitor.name }), active.id);
  ctx.deps.log.warn('Incident reported; the Monitor has been alerted', {
    journeyId: active.id,
    incidentId: incident.id,
    monitorId: active.monitorId,
  });
}

/**
 * A reply that names the Incident's kind by number. Returns false when the text
 * names none, so the caller falls through to the rest of the Journey's replies.
 */
export async function answerIncidentType(
  ctx: FlowContext,
  active: Journey,
  open: Incident,
): Promise<boolean> {
  const type = parseIncidentType(ctx.body);
  if (!type) return false;

  const updated = await setIncidentType(ctx.exec, open.id, type, ctx.now);
  if (!updated) return false;

  const monitor = await monitorOf(ctx, active);
  await reply(
    ctx,
    'incident_type_ack',
    incidentTypeAck({ label: INCIDENT_TYPE_LABEL[type], monitorName: monitor.name }),
    active.id,
  );
  return true;
}

/**
 * Arrival resolves an open Incident as `arrived`: the Traveller got there, so the
 * Monitor has nothing left to resolve. Called inside the arrival transaction.
 */
export async function resolveIncidentOnArrival(exec: Executor, journeyId: string, now: Date): Promise<void> {
  const open = await findOpenIncident(exec, journeyId);
  if (open) await resolveIncident(exec, open, { resolution: 'arrived' }, now);
}
