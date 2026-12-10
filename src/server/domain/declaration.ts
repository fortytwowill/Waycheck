import { declarationHint, type BlockReason, type HintReason } from './messages';
import { parseTime } from './parse-time';
import { classifyReply, normaliseReply } from './reply';
import type { RouteOption } from './route';
import { ROAD_BY_REPLY, WEATHER_BY_REPLY } from './risk-score';
import type {
  NightTravelAnswer,
  PhoneCoverage,
  RoadCondition,
  WeatherCondition,
} from '../db/schema';

/**
 * One declaration step: validate an answer and say what comes next.
 *
 * Pure by design. The strike count, the idle timer and the database row belong
 * to the inbound handler, so this module can be read as the answer to a single
 * question: is this answer good, and what do we ask next?
 *
 * Step order and validation are docs/BACKEND.md:185. The Route step replaces the
 * old arrival time: the Traveller picks one of the numbered Routes, and the
 * arrival follows from it (docs/adr/0014). The seven Risk Score questions sit
 * between the Route and the hands-free question.
 */

export const DECLARATION_STEPS = [
  'start_point',
  'destination',
  'departure',
  'route',
  'hours_slept',
  'physical_condition',
  'mental_condition',
  'weather',
  'road_conditions',
  'night_travel',
  'phone_coverage',
  'hands_free',
] as const;

export type DeclarationStep = (typeof DECLARATION_STEPS)[number];

/**
 * Answers given so far. Every field is absent until its step is answered.
 *
 * `| undefined` is explicit because exactOptionalPropertyTypes is on and the
 * inbound handler builds this from a half-filled Journey row, where an
 * unanswered column reads as undefined rather than being missing.
 */
export interface DeclaredSoFar {
  readonly startPoint?: string | undefined;
  readonly destination?: string | undefined;
  readonly departure?: Date | undefined;
  readonly routeChoice?: number | undefined;
  readonly arrival?: Date | undefined;
  readonly minutesSlept?: number | undefined;
  readonly physicalCondition?: number | undefined;
  readonly mentalCondition?: number | undefined;
  readonly declaredWeather?: WeatherCondition | undefined;
  readonly declaredWeatherNote?: string | undefined;
  readonly declaredRoad?: RoadCondition | undefined;
  readonly declaredRoadNote?: string | undefined;
  readonly nightTravel?: NightTravelAnswer | undefined;
  readonly phoneCoverage?: PhoneCoverage | undefined;
  readonly handsFree?: boolean | undefined;
}

export interface DeclarationContext {
  readonly now: Date;
  readonly zone: string;
  readonly declared: DeclaredSoFar;
  /** The Routes offered for this Journey, in the order the Traveller was shown them. */
  readonly routes?: readonly RouteOption[] | undefined;
}

export type StepOutcome =
  | {
      readonly kind: 'accepted';
      readonly declared: DeclaredSoFar;
      readonly nextStep: DeclarationStep | null;
    }
  | { readonly kind: 'invalid'; readonly hint: string }
  | { readonly kind: 'blocked'; readonly reason: BlockReason };

const PLACE_MIN_LENGTH = 2;
const PLACE_MAX_LENGTH = 100;

// ponytail: longer notes are cut, not refused
const ANSWER_NOTE_MAX_LENGTH = 120;
const ANSWER_NOTE_MIN_LENGTH = 2;

const MS_PER_SECOND = 1000;

/** The step after `step`, or null when the declaration is complete. */
export function nextStep(step: DeclarationStep): DeclarationStep | null {
  const at = DECLARATION_STEPS.indexOf(step);
  return DECLARATION_STEPS[at + 1] ?? null;
}

function invalid(step: DeclarationStep, reason: HintReason): StepOutcome {
  return { kind: 'invalid', hint: declarationHint(step, reason) };
}

function accept(declared: DeclaredSoFar, step: DeclarationStep): StepOutcome {
  return { kind: 'accepted', declared, nextStep: nextStep(step) };
}

function answerPlace(
  step: 'start_point' | 'destination',
  answer: string,
  ctx: DeclarationContext,
): StepOutcome {
  const place = answer.trim();
  if (place.length < PLACE_MIN_LENGTH) return invalid(step, 'too_short');
  if (place.length > PLACE_MAX_LENGTH) return invalid(step, 'too_long');

  const declared =
    step === 'start_point'
      ? { ...ctx.declared, startPoint: place }
      : { ...ctx.declared, destination: place };
  return accept(declared, step);
}

function answerDeparture(answer: string, ctx: DeclarationContext): StepOutcome {
  const parsed = parseTime(answer, { now: ctx.now, zone: ctx.zone, kind: 'departure' });
  if (!parsed.ok) return invalid('departure', parsed.error.code);
  return accept({ ...ctx.declared, departure: parsed.value }, 'departure');
}

/**
 * The Route the Traveller picked fixes the arrival: departure plus the Route's
 * Estimated Duration (docs/adr/0014). The choice is refused when no Route was
 * offered or the number names none of them.
 */
function answerRoute(answer: string, ctx: DeclarationContext): StepOutcome {
  const choice = parseChoice(answer, ctx.routes ?? []);
  if (!choice) return invalid('route', 'not_a_route');

  const departure = ctx.declared.departure;
  if (!departure) throw new Error('the Route was answered before the departure');

  const arrival = new Date(departure.getTime() + choice.value.estimatedDurationSec * MS_PER_SECOND);
  const routeChoice = (ctx.routes ?? []).indexOf(choice.value) + 1;
  return accept({ ...ctx.declared, routeChoice, arrival }, 'route');
}

const HOURS_SLEPT = /^(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:H|HR|HRS|HOUR|HOURS)?$/;
const MAX_HOURS_SLEPT = 24;

function answerHoursSlept(answer: string, ctx: DeclarationContext): StepOutcome {
  const match = HOURS_SLEPT.exec(normaliseReply(answer));
  const hours = match?.[1] ? Number(match[1].replace(',', '.')) : Number.NaN;
  if (Number.isNaN(hours) || hours > MAX_HOURS_SLEPT) return invalid('hours_slept', 'not_hours');
  return accept({ ...ctx.declared, minutesSlept: Math.round(hours * 60) }, 'hours_slept');
}

function answerCondition(
  step: 'physical_condition' | 'mental_condition',
  answer: string,
  ctx: DeclarationContext,
): StepOutcome {
  const normalised = normaliseReply(answer);
  if (!/^[1-3]$/.test(normalised)) return invalid(step, 'not_one_to_three');
  const value = Number(normalised);
  const declared =
    step === 'physical_condition'
      ? { ...ctx.declared, physicalCondition: value }
      : { ...ctx.declared, mentalCondition: value };
  return accept(declared, step);
}

/** A numbered reply with optional words after it: "7 smoke from fires". */
const NUMBERED_REPLY = /^(\d)(?:[\s.,:;)-]+(.*))?$/su;

export function parseChoice<T>(
  answer: string,
  choices: readonly T[],
): { readonly value: T; readonly words: string } | undefined {
  const match = NUMBERED_REPLY.exec(answer.trim());
  const value = match?.[1] ? choices[Number(match[1]) - 1] : undefined;
  return value === undefined ? undefined : { value, words: match?.[2]?.trim() ?? '' };
}

/** Words after the "other" number, cut to length; null when there are too few. */
function otherNote(words: string): string | null {
  const note = words.slice(0, ANSWER_NOTE_MAX_LENGTH);
  return note.length < ANSWER_NOTE_MIN_LENGTH ? null : note;
}

function answerWeather(answer: string, ctx: DeclarationContext): StepOutcome {
  const choice = parseChoice(answer, WEATHER_BY_REPLY);
  if (!choice) return invalid('weather', 'not_one_to_seven');
  if (choice.value !== 'other') {
    return accept({ ...ctx.declared, declaredWeather: choice.value }, 'weather');
  }
  const note = otherNote(choice.words);
  if (note === null) return invalid('weather', 'other_needs_words');
  return accept({ ...ctx.declared, declaredWeather: 'other', declaredWeatherNote: note }, 'weather');
}

function answerRoad(answer: string, ctx: DeclarationContext): StepOutcome {
  const choice = parseChoice(answer, ROAD_BY_REPLY);
  if (!choice) return invalid('road_conditions', 'not_one_to_six');
  if (choice.value !== 'other') {
    return accept({ ...ctx.declared, declaredRoad: choice.value }, 'road_conditions');
  }
  const note = otherNote(choice.words);
  if (note === null) return invalid('road_conditions', 'other_needs_words');
  return accept(
    { ...ctx.declared, declaredRoad: 'other', declaredRoadNote: note },
    'road_conditions',
  );
}

const UNSURE_REPLIES: ReadonlySet<string> = new Set([
  'UNSURE',
  'NOT SURE',
  'MAYBE',
  'DONT KNOW',
  "DON'T KNOW",
  'IDK',
]);

function parseYesNoUnsure(answer: string): 'yes' | 'no' | 'unsure' | undefined {
  const reply = classifyReply(answer);
  if (reply === 'YES') return 'yes';
  if (reply === 'NO') return 'no';
  return UNSURE_REPLIES.has(normaliseReply(answer).replaceAll('\u2019', "'")) ? 'unsure' : undefined;
}

function answerNightTravel(answer: string, ctx: DeclarationContext): StepOutcome {
  const night = parseYesNoUnsure(answer);
  if (!night) return invalid('night_travel', 'not_yes_no_unsure');
  return accept({ ...ctx.declared, nightTravel: night }, 'night_travel');
}

function answerPhoneCoverage(answer: string, ctx: DeclarationContext): StepOutcome {
  const coverage = parseYesNoUnsure(answer);
  if (!coverage) return invalid('phone_coverage', 'not_yes_no_unsure');
  return accept({ ...ctx.declared, phoneCoverage: coverage }, 'phone_coverage');
}

/**
 * Safety: NO blocks the Journey rather than refusing the answer. A Traveller
 * without a hands-free device cannot answer a Check-in while driving, so the
 * product refuses to pretend someone is watching.
 */
function answerHandsFree(answer: string, ctx: DeclarationContext): StepOutcome {
  const reply = classifyReply(answer);
  if (reply === 'NO') return { kind: 'blocked', reason: 'no_hands_free' };
  if (reply !== 'YES') return invalid('hands_free', 'not_yes_or_no');
  return accept({ ...ctx.declared, handsFree: true }, 'hands_free');
}

export function answerStep(
  step: DeclarationStep,
  answer: string,
  ctx: DeclarationContext,
): StepOutcome {
  switch (step) {
    case 'start_point':
    case 'destination':
      return answerPlace(step, answer, ctx);
    case 'departure':
      return answerDeparture(answer, ctx);
    case 'route':
      return answerRoute(answer, ctx);
    case 'hours_slept':
      return answerHoursSlept(answer, ctx);
    case 'physical_condition':
    case 'mental_condition':
      return answerCondition(step, answer, ctx);
    case 'weather':
      return answerWeather(answer, ctx);
    case 'road_conditions':
      return answerRoad(answer, ctx);
    case 'night_travel':
      return answerNightTravel(answer, ctx);
    case 'phone_coverage':
      return answerPhoneCoverage(answer, ctx);
    case 'hands_free':
      return answerHandsFree(answer, ctx);
  }
}

/**
 * The first step, in order, whose answer is still missing, or null when every
 * answer is in. A declaration begun before the road and night questions existed
 * reaches its last answer with those two missing; asking the first unanswered
 * step rather than the next one in order means the Traveller is asked only
 * those, and is never asked again what they already answered.
 */
export function firstUnansweredStep(d: DeclaredSoFar): DeclarationStep | null {
  const answers: readonly (readonly [DeclarationStep, unknown])[] = [
    ['start_point', d.startPoint],
    ['destination', d.destination],
    ['departure', d.departure],
    ['route', d.routeChoice],
    ['hours_slept', d.minutesSlept],
    ['physical_condition', d.physicalCondition],
    ['mental_condition', d.mentalCondition],
    ['weather', d.declaredWeather],
    ['road_conditions', d.declaredRoad],
    ['night_travel', d.nightTravel],
    ['phone_coverage', d.phoneCoverage],
    ['hands_free', d.handsFree],
  ];
  return answers.find(([, answer]) => answer === undefined)?.[0] ?? null;
}
