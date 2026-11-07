import { MAX_JOURNEY_HOURS } from '../config';
import type { CloseReason } from '../db/schema';
import type { DeclarationStep } from './declaration';
import { formatWallTime, type TimeErrorCode } from './parse-time';

/**
 * Every string Waycheck sends. CLAUDE.md forbids copy inlined in a handler:
 * a Monitor is trained to recognise these exact sentences, so an edit made in
 * one handler would silently change what an alert looks like in another.
 *
 * Wording marked required in docs/BACKEND.md is reproduced to the character and
 * covered by tests/unit/messages.test.ts.
 */

/** Why a declaration answer was refused, in the words the hint needs. */
export type HintReason = TimeErrorCode | 'too_short' | 'too_long' | 'not_yes_or_no';

const QUESTIONS: Readonly<Record<DeclarationStep, string>> = {
  start_point: 'Where are you starting from?',
  destination: 'Where are you going?',
  departure: 'What time are you leaving today? For example 14:30 or 3pm.',
  arrival:
    'What time do you expect to arrive? For example 18:00 or 6pm. It has to be later today.',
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
 */
export type ClosedReason = Exclude<CloseReason, 'arrived'>;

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
    no_hands_free: declarationBlocked('no_hands_free'),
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
 * Why a START was refused. `SPEC.md` Reliability 8: a Journey nobody can be
 * alerted about is not safe, so the refusal is deliberate and says so.
 */
export function startRefusedDegraded(): string {
  return (
    'Waycheck: Journeys cannot start while messaging is down. ' +
    'Nobody could be alerted for you. Please try again shortly.'
  );
}
