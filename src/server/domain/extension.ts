import { err, ok, type Result } from './result';
import { parseTime } from './parse-time';
import { riskScore, type RiskAnswers } from './risk-score';

/**
 * Pure rules for an Arrival Extension (`SPEC.md` Journey lifecycle 8): is the
 * new time acceptable, and does it need an Approver.
 */

export type ExtensionTimeErrorCode = 'unparseable' | 'not_later' | 'too_long';

export function parseExtensionTime(input: {
  readonly text: string;
  readonly now: Date;
  readonly zone: string;
  readonly startedAt: Date;
  readonly currentDue: Date;
}): Result<Date, { readonly code: ExtensionTimeErrorCode }> {
  const parsed = parseTime(input.text, {
    now: input.now,
    zone: input.zone,
    kind: 'arrival',
    departure: input.startedAt,
  });
  if (!parsed.ok) {
    const { code } = parsed.error;
    if (code === 'before_departure') return err({ code: 'not_later' });
    if (code === 'too_long') return err({ code: 'too_long' });
    return err({ code: 'unparseable' });
  }
  const floor = Math.max(input.now.getTime(), input.currentDue.getTime());
  if (parsed.value.getTime() <= floor) return err({ code: 'not_later' });
  return ok(parsed.value);
}

export function assessExtension(input: {
  readonly riskBefore: number | null;
  readonly answers: Omit<RiskAnswers, 'durationMs'> | null;
  readonly startedAt: Date;
  readonly newArrival: Date;
  readonly threshold: number;
}): { readonly riskAfter: number | null; readonly approvalRequired: boolean } {
  const riskAfter = input.answers
    ? riskScore({
        ...input.answers,
        durationMs: input.newArrival.getTime() - input.startedAt.getTime(),
      })
    : null;
  // A score that cannot be computed never requires Approval.
  const approvalRequired =
    riskAfter !== null &&
    riskAfter > input.threshold &&
    (input.riskBefore === null || riskAfter > input.riskBefore);
  return { riskAfter, approvalRequired };
}
