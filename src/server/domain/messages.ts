import { APPROVAL_REASON_SMS_MAX_CHARS, ENROLMENT_LINK_TTL_DAYS, MAX_JOURNEY_HOURS, RISK_SCORE_THRESHOLD_DEFAULT } from '../config';
import type { CloseReason, DenialCause, FallbackLadder, PersonRole } from '../db/schema';
import type { DeclarationStep } from './declaration';
import type { ApprovalReason, DaylightWindow } from './departure-approval';
import { ROLE_NAME, withArticle } from './enrolment';
import { formatDuration, formatWallTime, type TimeErrorCode } from './parse-time';
import type { RouteOption } from './route';

/**
 * Every string Waycheck sends. CLAUDE.md forbids copy inlined in a handler:
 * a Monitor is trained to recognise these exact sentences, so an edit made in
 * one handler would silently change what an alert looks like in another.
 *
 * Wording marked required in docs/BACKEND.md is reproduced to the character and
 * covered by tests/unit/messages.test.ts.
 */

/** Why a declaration answer was refused, in the words the hint needs. */
export type HintReason =
  | TimeErrorCode
  | 'too_short'
  | 'too_long'
  | 'not_yes_or_no'
  | 'not_hours'
  | 'not_one_to_three'
  | 'not_one_to_seven'
  | 'not_one_to_six'
  | 'other_needs_words'
  | 'not_yes_no_unsure'
  | 'not_a_route';

const QUESTIONS: Readonly<Record<DeclarationStep, string>> = {
  start_point: 'Where are you starting from?',
  destination: 'Where are you going?',
  departure: 'What time are you leaving today? For example 14:30 or 3pm.',
  route: 'Reply with the number of the Route you will take.',
  hours_slept: 'How many hours did you sleep last night? Reply with a number, for example 7.',
  physical_condition:
    'How do you feel physically? Reply with a number. 1 well rested, 2 tired, 3 unwell.',
  mental_condition:
    'How do you feel mentally? Reply with a number. 1 calm and focused, 2 a little stressed, 3 very stressed.',
  weather:
    'How is the weather along your route, at its worst? Check the forecast if you can. Reply with a number: 1 clear, 2 rain, 3 snow, 4 fog or smoke, 5 ice or freezing rain, 6 strong wind, 7 other (reply 7 and a few words).',
  road_conditions:
    'How are the roads along your route, at their worst? Check 511 or DriveBC if you can. Reply with a number: 1 dry, 2 wet, 3 snow or slush, 4 icy, 5 closure or construction, 6 other (reply 6 and a few words).',
  night_travel:
    "Will any part of your Journey be in the dark, before sunrise or after sunset? Check today's sunrise and sunset if you are not sure. Reply YES, NO or UNSURE.",
  phone_coverage: 'Will you have phone coverage for the whole Journey? Reply YES, NO or UNSURE.',
  hands_free: 'Will you use a hands-free (Bluetooth) device while driving? Reply YES or NO.',
};

export function declarationQuestion(step: DeclarationStep): string {
  return QUESTIONS[step];
}

/**
 * The extra sentence an invalid answer earns, on top of the question itself.
 * Empty when the question already shows what is wanted: a refused `3pm` needs
 * no more than the examples it already carries.
 */
function guidance(step: DeclarationStep, reason: HintReason): string {
  if (step === 'start_point' || step === 'destination') {
    return 'Please use between 2 and 100 characters.';
  }

  switch (reason) {
    case 'in_the_past':
      return 'That time has already gone by.';
    case 'departure_required':
      return 'Tell me your departure time first.';
    case 'before_departure':
      return 'It has to be after you leave.';
    case 'too_long':
      return `A Journey can be at most ${MAX_JOURNEY_HOURS} hours.`;
    case 'not_hours':
      return 'Please reply with the hours you slept, from 0 to 24.';
    case 'not_one_to_three':
      return 'Please reply 1, 2 or 3.';
    case 'not_one_to_seven':
      return 'Please reply with one number from 1 to 7.';
    case 'not_one_to_six':
      return 'Please reply with one number from 1 to 6.';
    case 'other_needs_words':
      return step === 'road_conditions'
        ? 'Please reply 6 and a few words, for example 6 gravel section.'
        : 'Please reply 7 and a few words, for example 7 smoke from fires.';
    case 'not_yes_no_unsure':
      return 'Please reply YES, NO or UNSURE.';
    default:
      return '';
  }
}

export function declarationHint(step: DeclarationStep, reason: HintReason): string {
  const extra = guidance(step, reason);
  return extra === '' ? QUESTIONS[step] : `${extra} ${QUESTIONS[step]}`;
}

export interface DeclarationSummaryInput {
  readonly startPoint: string;
  readonly destination: string;
  readonly departure: Date;
  readonly arrival: Date;
  readonly zone: string;
}

export function declarationSummary(input: DeclarationSummaryInput): string {
  const departure = formatWallTime(input.departure, input.zone);
  const arrival = formatWallTime(input.arrival, input.zone);
  return (
    `Waycheck: ${input.startPoint} to ${input.destination}, leaving ${departure}, ` +
    `arriving ${arrival}. Reply START when you set off, or CANCEL to call it off.`
  );
}

/** Why a declared Journey may not start. Only one reason exists in the slice. */
export type BlockReason = 'no_hands_free';

export function declarationBlocked(reason: BlockReason): string {
  const reasons: Readonly<Record<BlockReason, string>> = {
    no_hands_free:
      'Waycheck: a hands-free device is needed before a Journey can begin. ' +
      'Set one up, then text JOURNEY again.',
  };
  return reasons[reason];
}

export interface RouteQuestionInput {
  readonly destination: string;
  readonly departure: Date;
  readonly routes: readonly RouteOption[];
  readonly zone: string;
}

/** The numbered Routes, each with its driving time, its time with breaks and its arrival. */
export function routeQuestion(input: RouteQuestionInput): string {
  const lines = input.routes.map((route, index) => {
    const driving = formatDuration(Math.round(route.durationSec / 60));
    const estimated = formatDuration(Math.round(route.estimatedDurationSec / 60));
    const arrival = new Date(input.departure.getTime() + route.estimatedDurationSec * 1000);
    return `${String(index + 1)}: ${route.description}, ${driving} driving, about ${estimated} with breaks, arriving ${formatWallTime(arrival, input.zone)}.`;
  });
  return `Waycheck: Routes to ${input.destination}. ${lines.join(' ')} Reply with one number.`;
}

export function routesPending(): string {
  return 'Waycheck: still looking up your Routes. The list is on its way.';
}

/** A drive that cannot be declared because no Route fits in one day. */
export function routesTooLong(input: { readonly destination: string }): string {
  return (
    `Waycheck: the drive to ${input.destination} does not fit in one day, so this Journey cannot be declared. ` +
    'A longer trip is one Journey per day.'
  );
}

export function idleHelp(): string {
  return 'Text JOURNEY to declare a Journey.';
}

/**
 * What a Traveller is told when their Journey closes without arriving. Each
 * reason gets its own wording: "cancelled" and "timed out" mean different things
 * to someone standing beside a vehicle, and both have to end with the way back in.
 *
 * `arrived` is absent on purpose. An arrival is a success and gets its own
 * thanks message, not a closing notice.
 * `approval_denied` is texted by `departureDenied`, which names the reasons.
 */
export type ClosedReason = Exclude<CloseReason, 'arrived' | 'approval_denied'>;

export function journeyClosed(reason: ClosedReason): string {
  const bodies: Readonly<Record<ClosedReason, string>> = {
    traveller_cancelled: 'Waycheck: your Journey is cancelled. Text JOURNEY to declare a new one.',
    bad_input:
      'Waycheck: I could not understand your answers, so your Journey is cancelled. ' +
      'Text JOURNEY to try again.',
    idle_timeout:
      'Waycheck: we did not hear back from you, so your declaration is cancelled. ' +
      'Text JOURNEY to start again.',
    not_started:
      'Waycheck: you did not text START, so your Journey is closed and nobody is ' +
      'watching for you. Text JOURNEY to declare a new one.',
    monitor_closed:
      'Waycheck: your Journey is closed. Nobody is watching for you now. ' +
      'Text JOURNEY when you next set off.',
    no_hands_free: declarationBlocked('no_hands_free'),
    no_routes:
      'Waycheck: I could not get Routes from Google Maps, so this Journey cannot be declared. ' +
      'Text JOURNEY to try again shortly.',
  };
  return bodies[reason];
}

export interface StartConfirmationInput {
  readonly checkInTimes: readonly Date[];
  readonly monitorName: string;
  readonly monitorPhone: string;
  readonly zone: string;
}

export function startConfirmation(input: StartConfirmationInput): string {
  const times = input.checkInTimes.map((time) => formatWallTime(time, input.zone)).join(', ');
  return (
    `Waycheck: Journey started. Check-ins at ${times}. Reply OK to each. ` +
    `Reply ARRIVED when you arrive. Your Monitor is ${input.monitorName}, ${input.monitorPhone}.`
  );
}

export function checkInPrompt(input: { readonly sequence: number; readonly total: number }): string {
  return `Waycheck check-in ${input.sequence} of ${input.total}: reply OK if you are safe.`;
}

/**
 * The one re-prompt an unclear reply earns while a Check-in is awaiting an
 * answer (docs/BACKEND.md:152). A second unclear reply counts as no reply, so
 * this text has to make the single word that works unmistakable.
 */
export function checkInReprompt(): string {
  return 'Waycheck: I did not understand that. Reply OK if you are safe.';
}

/** An `OK` with nothing awaiting it. Wording fixed by docs/BACKEND.md:154. */
export function checkInNoneDue(): string {
  return 'No Check-in is due right now.';
}

export interface MonitorAlertIncidentInput {
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly startPoint: string;
  readonly destination: string;
}

/** The Monitor's alert that an Incident was reported. The ladder in `SPEC.md` Reliability 2 applies to it. */
export function monitorAlertIncident(input: MonitorAlertIncidentInput): string {
  return (
    `Waycheck ALERT: ${input.travellerName} reported an Incident on their Journey from ` +
    `${input.startPoint} to ${input.destination}. Please call ${input.travellerPhone}.`
  );
}

/** Asked straight after the Incident is opened: the Traveller picks its kind by number. */
export function incidentTypeQuestion(input: { readonly monitorName: string }): string {
  return (
    `Waycheck: Incident reported. Your Monitor ${input.monitorName} has been told and will call you. ` +
    'What happened? Reply with a number: 1 breakdown, 2 road closure, 3 accident, 4 weather change, 5 other.'
  );
}

export function incidentTypeAck(input: { readonly label: string; readonly monitorName: string }): string {
  return `Waycheck: noted, ${input.label}. ${input.monitorName} will call you.`;
}

export function incidentAlreadyOpen(input: { readonly monitorName: string }): string {
  return `Waycheck: your Incident is already reported. ${input.monitorName} will call you.`;
}

/** Sent when the Monitor resumes the Journey. Names the next Check-in still ahead, or the arrival reply if none is left. */
export function incidentResumed(input: { readonly nextCheckInAt: Date | undefined; readonly zone: string }): string {
  const next =
    input.nextCheckInAt === undefined
      ? 'Reply ARRIVED when you arrive.'
      : `Next Check-in at ${formatWallTime(input.nextCheckInAt, input.zone)}. Reply OK to it.`;
  return `Waycheck: your Incident is closed and your Journey continues. ${next}`;
}

export function arrivalPrompt(input: { readonly destination: string }): string {
  return `Waycheck: Have you arrived at ${input.destination}? Reply YES or NO.`;
}

export interface MissedCheckInInput {
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly sequence: number;
  readonly startPoint: string;
  readonly destination: string;
  readonly dueAt: Date;
  readonly zone: string;
}

export function monitorAlertMissedCheckIn(input: MissedCheckInInput): string {
  const due = formatWallTime(input.dueAt, input.zone);
  return (
    `Waycheck ALERT: ${input.travellerName} did not answer check-in ${input.sequence} ` +
    `on their Journey from ${input.startPoint} to ${input.destination}. Due ${due}. ` +
    `Please call ${input.travellerPhone}.`
  );
}

export interface NotArrivedInput {
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly destination: string;
  readonly expectedAt: Date;
  readonly zone: string;
}

export function monitorAlertNotArrived(input: NotArrivedInput): string {
  const expected = formatWallTime(input.expectedAt, input.zone);
  return (
    `Waycheck ALERT: ${input.travellerName} has not confirmed arrival at ${input.destination}. ` +
    `Expected ${expected}. Please call ${input.travellerPhone}.`
  );
}

/** The arrival is a success, so it gets thanks rather than a closing notice. */
export function arrivalThanks(input: { readonly destination: string }): string {
  return (
    `Waycheck: thanks, glad you made it to ${input.destination}. Your Journey is closed. ` +
    'Text JOURNEY when you next set off.'
  );
}

/**
 * What a Traveller who answered `NO` to the arrival prompt is told. The Journey
 * stays underway and the Monitor has been alerted, so the Traveller is told to
 * expect that call rather than left wondering whether anything happened.
 */
export function monitorWillCall(input: { readonly monitorName: string }): string {
  return `Waycheck: thanks for letting us know. Your Monitor ${input.monitorName} will call you.`;
}

/**
 * Degraded Mode, `SPEC.md` Reliability 4. The Traveller's wording is fixed by
 * the spec and reproduced to the character: it has to say that monitoring has
 * stopped, that the Monitor knows, and what number to call, in the few seconds
 * someone glances at a phone in a vehicle.
 */
export function degradedModeTraveller(input: { readonly monitorPhone: string }): string {
  return (
    'Waycheck monitoring is interrupted. Your Monitor has been told. ' +
    `Call ${input.monitorPhone} if you need help.`
  );
}

/**
 * The Monitor's version. It names the Traveller and their number, because the
 * Monitor's job for the length of the outage is to call them directly.
 */
export function degradedModeMonitor(input: {
  readonly travellerName: string;
  readonly travellerPhone: string;
}): string {
  return (
    `Waycheck ALERT: monitoring is interrupted, so Waycheck is not watching ` +
    `${input.travellerName}'s Journey. Please contact them on ${input.travellerPhone} ` +
    'until monitoring is restored.'
  );
}

/** Sent to both when service returns. `SPEC.md` Reliability 4 requires it. */
export function monitoringRestored(): string {
  return 'Waycheck: monitoring is working again. Check-ins continue as planned.';
}

/**
 * What the Voice Confirmation says, `GLOSSARY.md`: an automated call to the
 * Traveller asking for a keypress.
 *
 * Spoken to someone who is probably driving, so it leads with who is calling
 * and asks for one key. The digit is named twice because a caller who misses it
 * has to wait for the whole script again.
 */
export function voiceCheckInScript(input: { readonly sequence: number }): string {
  return (
    `This is Waycheck calling about check-in ${String(input.sequence)}. ` +
    'Press 1 if you are safe. Press 1 to confirm.'
  );
}

/** Spoken once a keypress confirms the Check-in. */
export function voiceCheckInThanks(): string {
  return 'Thank you. Your check-in is recorded. Drive safely.';
}

/** Spoken when a key other than 1 is pressed, before the call asks again. */
export function voiceCheckInUnclear(): string {
  return 'Sorry, I did not get that.';
}

/**
 * Spoken when the call reaches someone but no Check-in is waiting, usually
 * because the Traveller texted `OK` while the phone was ringing.
 */
export function voiceCheckInNoneDue(): string {
  return 'Your check-in is already recorded. Thank you.';
}

export interface UndeliveredAlertInput {
  readonly purpose: string;
  readonly toPhone: string;
  readonly journeyId: string | null;
  readonly attempts: number;
  /** The text that never arrived, so the reader can act on it by phone. */
  readonly body: string;
}

export interface EmailBody {
  readonly subject: string;
  readonly text: string;
}

/**
 * The Undelivered Alert, `SPEC.md` Reliability 2: a Monitor alert whose texts
 * all failed to reach anyone.
 *
 * It is the last line of the promise that someone is watching, so it carries
 * everything needed to act by hand: the unredacted number to call and the words
 * that should have reached them. It goes to the operator, not to a Traveller.
 */
export function undeliveredAlertEmail(input: UndeliveredAlertInput): EmailBody {
  const journey = input.journeyId ?? 'none';
  return {
    subject: 'Waycheck UNDELIVERED ALERT: nobody received a safety alert',
    text:
      `A Waycheck alert could not be delivered after ${String(input.attempts)} attempts.\n\n` +
      `Purpose: ${input.purpose}\n` +
      `Intended recipient: ${input.toPhone}\n` +
      `Journey: ${journey}\n\n` +
      `The text that did not arrive:\n${input.body}\n\n` +
      'Nobody has been told by Waycheck. Please contact the people involved directly.',
  };
}

/**
 * The Degraded Mode email to every Admin. An Admin has an email address and no
 * phone, so the platform's notices reach them as mail.
 */
export function degradedModeEmail(input: {
  readonly since: Date;
  readonly reasons: string;
  readonly journeysUnderway: number;
}): EmailBody {
  return {
    subject: 'Waycheck is in Degraded Mode: monitoring is interrupted',
    text:
      `Waycheck found itself unhealthy at ${input.since.toISOString()}.\n\n` +
      `What it found: ${input.reasons}\n` +
      `Journeys underway: ${String(input.journeysUnderway)}\n\n` +
      'Travellers on the road and their Monitors have been texted. No Journey can start ' +
      'until monitoring is restored. Check the worker process and the database.',
  };
}

/** The recovery email to every Admin, `SPEC.md` Reliability 4. */
export function monitoringRestoredEmail(input: {
  readonly startedAt: Date;
  readonly endedAt: Date;
}): EmailBody {
  return {
    subject: 'Waycheck monitoring is restored',
    text:
      'Monitoring is working again. ' +
      `The interruption lasted from ${input.startedAt.toISOString()} to ${input.endedAt.toISOString()}. ` +
      'Travellers and Monitors have been texted. Journeys can start again.',
  };
}

/** To a company's Admins when its messaging check starts failing: Journeys cannot start. */
export function messagingDownEmail(input: {
  readonly companyName: string;
  readonly detail: string;
}): EmailBody {
  return {
    subject: `Waycheck messaging is down for ${input.companyName}`,
    text:
      'The test of the Twilio credentials and sending number failed.\n\n' +
      `What it found: ${input.detail}\n\n` +
      'Journeys cannot start while messaging is down, because nobody could be alerted. ' +
      'Check the Twilio account and the Messaging credentials in Settings. ' +
      'Waycheck tests again every hour and when credentials are saved.',
  };
}

/** To a company's Admins when its messaging check passes again after failing. */
export function messagingRestoredEmail(input: {
  readonly companyName: string;
  readonly since: Date;
}): EmailBody {
  return {
    subject: `Waycheck messaging is working again for ${input.companyName}`,
    text:
      'The test of the Twilio credentials and sending number passed. ' +
      `Messaging was down since ${input.since.toISOString()}. ` +
      'Journeys can start again.',
  };
}

/**
 * Why a START was refused. `SPEC.md` Reliability 8: a Journey nobody can be
 * alerted about is not safe, so the refusal is deliberate and says so.
 */
export function startRefusedDegraded(): string {
  return (
    'Waycheck: Journeys cannot start while messaging is down. ' +
    'Nobody could be alerted for you. Please try again shortly.'
  );
}

export function startRefusedApprovalPending(): string {
  return 'Waycheck: your Journey is waiting for Approval. You will get a text with the answer. You cannot start until then.';
}

export function startRefusedChecksPending(): string {
  return 'Waycheck: still checking sunrise and sunset for your Journey. Text START again in a minute.';
}

/** Tells the Monitor their Traveller closed the Journey themselves. */
export function monitorArrivalNotice(input: {
  readonly travellerName: string;
  readonly destination: string;
  readonly arrivedAt: Date;
  readonly zone: string;
}): string {
  return (
    `Waycheck: ${input.travellerName} arrived at ${input.destination} at ` +
    `${formatWallTime(input.arrivedAt, input.zone)}. The Journey is closed.`
  );
}

export function arrivalExtended(input: {
  readonly newArrival: Date;
  readonly checkInTimes: readonly Date[];
  readonly zone: string;
}): string {
  const checkIns =
    input.checkInTimes.length > 0
      ? ` Check-ins at ${input.checkInTimes.map((t) => formatWallTime(t, input.zone)).join(', ')}. Reply OK to each.`
      : '';
  return (
    `Waycheck: your expected arrival is now ${formatWallTime(input.newArrival, input.zone)}.` +
    `${checkIns} Reply ARRIVED when you arrive.`
  );
}

function cutReason(reason: string): string {
  return reason.length > APPROVAL_REASON_SMS_MAX_CHARS
    ? `${reason.slice(0, APPROVAL_REASON_SMS_MAX_CHARS - 1)}…`
    : reason;
}

export function approvalRequest(input: {
  readonly requesterName: string;
  readonly travellerName: string;
  readonly destination: string;
  readonly newArrival: Date;
  readonly riskScore: number | null;
  readonly threshold: number;
  readonly reason: string;
  readonly zone: string;
}): string {
  return (
    `Waycheck APPROVAL: ${input.requesterName} extended ${input.travellerName}'s Journey to ` +
    `${input.destination} until ${formatWallTime(input.newArrival, input.zone)}. ` +
    `Risk Score is now ${input.riskScore ?? 'unknown'}, above the threshold of ${input.threshold}. ` +
    `Reason: ${cutReason(input.reason)}. Reply YES to approve or NO to deny.`
  );
}

export function approvalReprompt(input: {
  readonly travellerName: string;
  readonly newArrival: Date;
  readonly zone: string;
}): string {
  return (
    `Waycheck: reply YES to approve ${input.travellerName}'s extension to ` +
    `${formatWallTime(input.newArrival, input.zone)}, or NO to deny it.`
  );
}

export function approvalAnswerAck(input: {
  readonly approved: boolean;
  readonly travellerName: string;
  readonly newArrival: Date;
  readonly zone: string;
  readonly monitorName: string;
}): string {
  const time = formatWallTime(input.newArrival, input.zone);
  return input.approved
    ? `Waycheck: thanks, ${input.travellerName}'s extension to ${time} is approved.`
    : `Waycheck: noted, ${input.travellerName}'s extension to ${time} is not approved. ` +
        `Their Monitor ${input.monitorName} will call them.`;
}

export function monitorExtensionApproved(input: {
  readonly approverName: string;
  readonly travellerName: string;
  readonly newArrival: Date;
  readonly zone: string;
}): string {
  return (
    `Waycheck: ${input.approverName} approved ${input.travellerName}'s extension to ` +
    `${formatWallTime(input.newArrival, input.zone)}.`
  );
}

export function monitorAlertExtensionDenied(input: {
  readonly cause: DenialCause;
  readonly approverName: string | null;
  readonly travellerName: string;
  readonly travellerPhone: string;
  readonly newArrival: Date;
  readonly zone: string;
}): string {
  const time = formatWallTime(input.newArrival, input.zone);
  const call = `Please call ${input.travellerPhone}.`;
  switch (input.cause) {
    case 'approver_no':
      return `Waycheck ALERT: ${input.approverName ?? 'An Approver'} did not approve ${input.travellerName}'s extension to ${time}. ${call}`;
    case 'timeout':
      return `Waycheck ALERT: no Approver answered about ${input.travellerName}'s extension to ${time}, so it is not approved. ${call}`;
    case 'no_approver':
      return `Waycheck ALERT: ${input.travellerName}'s extension to ${time} needs Approval, but no Approver is set up, so it is not approved. ${call}`;
  }
}

/** Why a Journey needs Approval before START, with the facts each reason's wording names. */
export interface ApprovalReasonsInput {
  readonly reasons: readonly ApprovalReason[];
  readonly riskScore: number | null;
  readonly window: DaylightWindow | null;
  readonly zone: string;
}

function reasonPhrase(reason: ApprovalReason, input: ApprovalReasonsInput): string {
  switch (reason) {
    case 'risk_score':
      return `the Risk Score is ${input.riskScore ?? 'unknown'}, above the threshold of ${RISK_SCORE_THRESHOLD_DEFAULT}`;
    case 'phone_coverage':
      return 'phone coverage is not full';
    case 'daylight_outside':
      return input.window
        ? `part of it is outside the Daylight Window (sunrise ${formatWallTime(input.window.sunrise, input.zone)}, sunset ${formatWallTime(input.window.sunset, input.zone)})`
        : 'part of it is outside the Daylight Window';
    case 'daylight_unknown':
      return 'sunrise and sunset could not be confirmed';
  }
}

function reasonPhrases(input: ApprovalReasonsInput): string {
  return input.reasons.map((reason) => reasonPhrase(reason, input)).join('; ');
}

export function departureApprovalRequest(
  input: ApprovalReasonsInput & {
    readonly travellerName: string;
    readonly startPoint: string;
    readonly destination: string;
    readonly departure: Date;
    readonly arrival: Date;
  },
): string {
  return (
    `Waycheck APPROVAL: ${input.travellerName} wants to drive ${input.startPoint} to ${input.destination}, ` +
    `leaving ${formatWallTime(input.departure, input.zone)}, arriving ${formatWallTime(input.arrival, input.zone)}. ` +
    `Approval is needed because ${reasonPhrases(input)}. Reply YES to approve or NO to deny.`
  );
}

export function departureApprovalRequested(input: ApprovalReasonsInput & { readonly approverName: string }): string {
  return (
    `Waycheck: your Journey needs Approval before you can start, because ${reasonPhrases(input)}. ` +
    `${input.approverName} has been asked. You will get a text with the answer.`
  );
}

export function departureApproved(input: { readonly approverName: string; readonly destination: string }): string {
  return `Waycheck: ${input.approverName} approved your Journey to ${input.destination}. Text START when you set off.`;
}

export function departureDenied(input: ApprovalReasonsInput): string {
  return (
    `Waycheck: your Journey needed Approval because ${reasonPhrases(input)}, and it was not approved, ` +
    'so it is cancelled. Text JOURNEY to declare again, or call your Monitor.'
  );
}

export function departureApprovalAnswerAck(input: { readonly approved: boolean; readonly travellerName: string }): string {
  return input.approved
    ? `Waycheck: thanks, ${input.travellerName}'s Journey is approved. They have been told.`
    : `Waycheck: noted, ${input.travellerName}'s Journey is not approved. They have been told it is cancelled.`;
}

export function departureApprovalReprompt(input: { readonly travellerName: string }): string {
  return `Waycheck: reply YES to approve ${input.travellerName}'s Journey, or NO to deny it.`;
}

export function enrolmentInvitationText(input: {
  readonly companyName: string;
  readonly url: string;
  readonly role: PersonRole;
}): string {
  const tail = `Fill in your details here: ${input.url} The link works for ${ENROLMENT_LINK_TTL_DAYS} days.`;
  switch (input.role) {
    case 'traveller':
      return `Waycheck: ${input.companyName} invites you to enrol for Journey check-ins. ${tail}`;
    case 'monitor':
      return `Waycheck: ${input.companyName} invites you to be a Monitor, the person Waycheck alerts when a Traveller misses a Check-in. ${tail}`;
    case 'approver':
      return `Waycheck: ${input.companyName} invites you to be an Approver, the person who decides on higher-risk Journeys. ${tail}`;
  }
}

export function enrolmentInvitationEmail(input: {
  readonly companyName: string;
  readonly url: string;
  readonly role: PersonRole;
}): EmailBody {
  if (input.role === 'traveller') {
    return {
      subject: `Enrol with Waycheck for ${input.companyName}`,
      text: `${input.companyName} uses Waycheck to check on its people while they drive.\n\nFill in your details and your emergency contact here:\n\n${input.url}\n\nThe link works for ${ENROLMENT_LINK_TTL_DAYS} days. Your Admin reviews what you send before you can start a Journey.`,
    };
  }
  return {
    subject: `Become a Waycheck ${ROLE_NAME[input.role]} for ${input.companyName}`,
    text: `${input.companyName} uses Waycheck to check on its people while they drive, and invites you to be ${withArticle(input.role)}.\n\nRead what the role asks of you and fill in your details here:\n\n${input.url}\n\nThe link works for ${ENROLMENT_LINK_TTL_DAYS} days. Your Admin reviews what you send before you are added.`,
  };
}

export function enrolmentSubmittedEmail(input: {
  readonly personName: string;
  readonly companyName: string;
  readonly reviewUrl: string;
}): EmailBody {
  return {
    subject: `${input.personName} sent their Waycheck enrolment`,
    text: `${input.personName} filled in their Waycheck enrolment for ${input.companyName}. Review and approve it here:\n\n${input.reviewUrl}`,
  };
}

export function contactWelcomeText(input: {
  readonly personName: string;
  readonly companyName: string;
  readonly role: FallbackLadder;
  readonly signInUrl: string;
}): string {
  const { personName, companyName, signInUrl } = input;
  if (input.role === 'monitor') {
    return `Waycheck: welcome, ${personName}. ${companyName} has added you as a Monitor. If a Traveller misses a Check-in or does not arrive, Waycheck texts you, then calls. Call the Traveller straight away. Sign in to the Console at ${signInUrl}`;
  }
  return `Waycheck: welcome, ${personName}. ${companyName} has added you as an Approver. When a Journey needs your Approval, Waycheck texts you: reply YES or NO. Sign in to the Console at ${signInUrl}`;
}

export function contactWelcomeEmail(input: {
  readonly personName: string;
  readonly companyName: string;
  readonly role: FallbackLadder;
  readonly signInUrl: string;
  readonly email: string;
}): EmailBody {
  const { personName, companyName, signInUrl, email } = input;
  const duties =
    input.role === 'monitor'
      ? [
          `${companyName} has added you as a Monitor on Waycheck.`,
          '',
          'What you do:',
          '1. If a Traveller misses a Check-in or does not confirm their Arrival, Waycheck texts you an alert, then calls you.',
          "2. Call the Traveller straight away. Their emergency contact is on the Journey's Timeline in the Console.",
          '3. Once you have reached them, close the Journey or add time on the Live Board, with a short note.',
          '4. If you do not answer, Waycheck tries the next person on the Monitor list, so tell your Admin when you cannot cover.',
        ]
      : [
          `${companyName} has added you as an Approver on Waycheck.`,
          '',
          'What you do:',
          "1. When added time pushes a Journey's Risk Score above the threshold, Waycheck texts you to ask for your Approval.",
          "2. Reply YES to approve or NO to refuse. You can read the Traveller's risk evaluation on the Live Board first.",
          '3. If you do not answer in time, Waycheck asks the next Approver, and refuses the request if nobody answers. The Monitor is told either way.',
        ];
  return {
    subject: `You are a Waycheck ${ROLE_NAME[input.role]} for ${companyName}`,
    text: [`Hi ${personName},`, '', ...duties, '', `Sign in to the Console with ${email}: ${signInUrl}`].join('\n'),
  };
}

export function travellerWelcomeText(input: {
  readonly travellerName: string;
  readonly companyName: string;
  readonly smsNumber: string;
}): string {
  return `Waycheck: welcome, ${input.travellerName}. ${input.companyName} has approved you. Before you drive, text JOURNEY to ${input.smsNumber} and answer the questions. Text START when you leave, OK at each Check-in and ARRIVED when you get there.`;
}

export function travellerWelcomeEmail(input: {
  readonly travellerName: string;
  readonly companyName: string;
  readonly smsNumber: string;
}): EmailBody {
  return {
    subject: 'You are approved for Waycheck',
    text: [
      `Hi ${input.travellerName},`,
      '',
      `${input.companyName} has approved you for Waycheck. Waycheck checks on you by text while you drive, and alerts your Monitor if you do not answer.`,
      '',
      'How to use it:',
      `1. Before you set off, text JOURNEY to ${input.smsNumber}. Answer each question with a short reply.`,
      '2. Text START when you leave.',
      '3. Reply OK to each Check-in text. If you miss one, Waycheck calls you; press any key to answer.',
      '4. Text ARRIVED when you get there.',
      '5. Text CANCEL before you start if your plans change.',
      '',
      'Never text while driving. Pull over somewhere safe to reply.',
    ].join('\n'),
  };
}
