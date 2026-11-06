import { declarationHint, type BlockReason, type HintReason } from './messages';
import { parseTime } from './parse-time';
import { classifyReply } from './reply';

/**
 * One declaration step: validate an answer and say what comes next.
 *
 * Pure by design. The strike count, the idle timer and the database row belong
 * to the inbound handler, so this module can be read as the answer to a single
 * question: is this answer good, and what do we ask next?
 *
 * Step order and validation are docs/BACKEND.md:147. The five Risk Score
 * questions are a later issue and deliberately absent.
 */

export const DECLARATION_STEPS = [
  'start_point',
  'destination',
  'departure',
  'arrival',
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
  readonly arrival?: Date | undefined;
  readonly handsFree?: boolean | undefined;
}

export interface DeclarationContext {
  readonly now: Date;
  readonly zone: string;
  readonly declared: DeclaredSoFar;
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

function answerTime(
  step: 'departure' | 'arrival',
  answer: string,
  ctx: DeclarationContext,
): StepOutcome {
  const parsed = parseTime(answer, {
    now: ctx.now,
    zone: ctx.zone,
    kind: step,
    departure: ctx.declared.departure,
  });
  if (!parsed.ok) return invalid(step, parsed.error.code);

  const declared =
    step === 'departure'
      ? { ...ctx.declared, departure: parsed.value }
      : { ...ctx.declared, arrival: parsed.value };
  return accept(declared, step);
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
    case 'arrival':
      return answerTime(step, answer, ctx);
    case 'hands_free':
      return answerHandsFree(answer, ctx);
  }
}
