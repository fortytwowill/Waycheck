import type {
  ApprovalState,
  CheckInState,
  ConsentStatus,
  EnrolmentState,
  JourneyState,
  MessageStatus,
  IncidentState,
} from '../db/schema';

/**
 * The only place a lifecycle change is judged. Safety invariant 4: every state
 * change of a Journey, Check-in, Approval, Enrolment, outbox message or a
 * person's consent goes through here, and an edge not in the tables below is
 * refused rather than written.
 *
 * The tables are the state machine sections of docs/BACKEND.md, copied edge for
 * edge. They are pure: the row update and the message_log row that announces it
 * are the caller's transaction. That split is deliberate, because a guard that
 * also wrote would have to be mocked in order to test the guard.
 */

/** "No Journey row yet" is a real from-state: it is how a declaration starts. */
export type JourneyFrom = JourneyState | null;

export type ApprovalFrom = ApprovalState | null;

export type IncidentFrom = IncidentState | null;

export type EnrolmentFrom = EnrolmentState | null;

/** "No row yet": an outbox message is born `pending`, `sending` (Watchdog direct send) or `received`. */
export type MessageFrom = MessageStatus | null;

/** "No person yet": an approved Enrolment creates the person already consenting. */
export type ConsentFrom = ConsentStatus | null;

export type TransitionEntity =
  | 'journey'
  | 'check_in'
  | 'approval'
  | 'enrolment'
  | 'message'
  | 'consent'
  | 'incident';

export class InvalidTransitionError extends Error {
  override readonly name = 'InvalidTransitionError';

  constructor(
    readonly entity: TransitionEntity,
    readonly from: string | null,
    readonly to: string,
  ) {
    super(`${entity} cannot move from ${from ?? 'none'} to ${to}`);
  }
}

export const JOURNEY_EDGES: ReadonlyMap<JourneyFrom, ReadonlySet<JourneyState>> = new Map([
  [null, new Set<JourneyState>(['declaring'])],
  // declaring to declaring is the ordinary case: one answer, valid or not,
  // advances the step or burns a strike without leaving the state.
  ['declaring', new Set<JourneyState>(['declaring', 'ready', 'cancelled', 'expired'])],
  ['ready', new Set<JourneyState>(['underway', 'cancelled', 'expired'])],
  ['underway', new Set<JourneyState>(['arrived'])],
] satisfies readonly (readonly [JourneyFrom, ReadonlySet<JourneyState>])[]);

export const CHECK_IN_EDGES: ReadonlyMap<CheckInState, ReadonlySet<CheckInState>> = new Map([
  ['scheduled', new Set<CheckInState>(['prompted', 'skipped'])],
  ['prompted', new Set<CheckInState>(['confirmed', 'flagged', 'skipped'])],
  // A late OK still confirms. flag_alerted_at stays set, so the Monitor alert
  // that already went out remains on the record.
  ['flagged', new Set<CheckInState>(['acknowledged', 'confirmed'])],
  // A Monitor says they are calling. A late OK still confirms it.
  ['acknowledged', new Set<CheckInState>(['confirmed'])],
] satisfies readonly (readonly [CheckInState, ReadonlySet<CheckInState>])[]);

/**
 * An Incident (`docs/adr/0015`) is opened by the Traveller and resolved once by the
 * Monitor or by arrival. A resolved one never reopens; a second Incident is a new row.
 */
export const INCIDENT_EDGES: ReadonlyMap<IncidentFrom, ReadonlySet<IncidentState>> = new Map([
  [null, new Set<IncidentState>(['open'])],
  ['open', new Set<IncidentState>(['resolved'])],
] satisfies readonly (readonly [IncidentFrom, ReadonlySet<IncidentState>])[]);

export function canIncidentTransition(from: IncidentFrom, to: IncidentState): boolean {
  return INCIDENT_EDGES.get(from)?.has(to) ?? false;
}

export function assertIncidentTransition(from: IncidentFrom, to: IncidentState): void {
  if (!canIncidentTransition(from, to)) throw new InvalidTransitionError('incident', from, to);
}

/** An Approval is asked once, then decided or withdrawn; a decided one never moves again. */
export const APPROVAL_EDGES: ReadonlyMap<ApprovalFrom, ReadonlySet<ApprovalState>> = new Map([
  [null, new Set<ApprovalState>(['pending'])],
  ['pending', new Set<ApprovalState>(['approved', 'denied', 'withdrawn'])],
] satisfies readonly (readonly [ApprovalFrom, ReadonlySet<ApprovalState>])[]);

/** An invitation is answered once, then decided or cancelled; a decided one never moves again. */
export const ENROLMENT_EDGES: ReadonlyMap<EnrolmentFrom, ReadonlySet<EnrolmentState>> = new Map([
  [null, new Set<EnrolmentState>(['invited'])],
  ['invited', new Set<EnrolmentState>(['submitted', 'cancelled'])],
  ['submitted', new Set<EnrolmentState>(['approved', 'rejected'])],
] satisfies readonly (readonly [EnrolmentFrom, ReadonlySet<EnrolmentState>])[]);

/**
 * The outbox. `sending` is a claim: only the worker holding it may release it
 * or give up on it (`message-log.ts` checks the claim's `attempts`). `pending`
 * to `sent` is a slow gateway call that outlived its claim and still went out:
 * recording it is what stops the retry sending the text a second time.
 * `delivered`, `undelivered`, `failed` and `received` have no way out, which is
 * why a late or replayed receipt can never move them.
 */
export const MESSAGE_EDGES: ReadonlyMap<MessageFrom, ReadonlySet<MessageStatus>> = new Map([
  [null, new Set<MessageStatus>(['pending', 'sending', 'received'])],
  ['pending', new Set<MessageStatus>(['sending', 'sent'])],
  ['sending', new Set<MessageStatus>(['pending', 'sent', 'failed'])],
  ['sent', new Set<MessageStatus>(['delivered', 'undelivered', 'failed'])],
] satisfies readonly (readonly [MessageFrom, ReadonlySet<MessageStatus>])[]);

/**
 * A person's consent to be watched. `revoked` to `granted` is deliberate: a
 * removed Traveller re-enrols through a new, approved Enrolment, and their row
 * is reused because their past Journeys point at it. `granted` to `granted` is
 * an unlisted Monitor or Approver row reused by a new approval.
 */
export const CONSENT_EDGES: ReadonlyMap<ConsentFrom, ReadonlySet<ConsentStatus>> = new Map([
  [null, new Set<ConsentStatus>(['granted'])],
  ['pending', new Set<ConsentStatus>(['granted'])],
  ['granted', new Set<ConsentStatus>(['granted', 'revoked'])],
  ['revoked', new Set<ConsentStatus>(['granted'])],
] satisfies readonly (readonly [ConsentFrom, ReadonlySet<ConsentStatus>])[]);

/**
 * Every existing state an edge leads from into `to`: the `where` a conditional
 * update needs, derived from the table so a guard cannot drift from it.
 */
function statesInto<S extends string>(edges: ReadonlyMap<S | null, ReadonlySet<S>>, to: S): S[] {
  return [...edges].flatMap(([from, tos]) => (from !== null && tos.has(to) ? [from] : []));
}

export function messageStatusesInto(to: MessageStatus): MessageStatus[] {
  return statesInto(MESSAGE_EDGES, to);
}

export function consentStatusesInto(to: ConsentStatus): ConsentStatus[] {
  return statesInto(CONSENT_EDGES, to);
}

export function canMessageTransition(from: MessageFrom, to: MessageStatus): boolean {
  return MESSAGE_EDGES.get(from)?.has(to) ?? false;
}

export function assertMessageTransition(from: MessageFrom, to: MessageStatus): void {
  if (!canMessageTransition(from, to)) throw new InvalidTransitionError('message', from, to);
}

export function canConsentTransition(from: ConsentFrom, to: ConsentStatus): boolean {
  return CONSENT_EDGES.get(from)?.has(to) ?? false;
}

export function assertConsentTransition(from: ConsentFrom, to: ConsentStatus): void {
  if (!canConsentTransition(from, to)) throw new InvalidTransitionError('consent', from, to);
}

export function canJourneyTransition(from: JourneyFrom, to: JourneyState): boolean {
  return JOURNEY_EDGES.get(from)?.has(to) ?? false;
}

export function canCheckInTransition(from: CheckInState, to: CheckInState): boolean {
  return CHECK_IN_EDGES.get(from)?.has(to) ?? false;
}

export function canApprovalTransition(from: ApprovalFrom, to: ApprovalState): boolean {
  return APPROVAL_EDGES.get(from)?.has(to) ?? false;
}

export function assertJourneyTransition(from: JourneyFrom, to: JourneyState): void {
  if (!canJourneyTransition(from, to)) throw new InvalidTransitionError('journey', from, to);
}

export function assertCheckInTransition(from: CheckInState, to: CheckInState): void {
  if (!canCheckInTransition(from, to)) throw new InvalidTransitionError('check_in', from, to);
}

export function assertApprovalTransition(from: ApprovalFrom, to: ApprovalState): void {
  if (!canApprovalTransition(from, to)) throw new InvalidTransitionError('approval', from, to);
}

export function canEnrolmentTransition(from: EnrolmentFrom, to: EnrolmentState): boolean {
  return ENROLMENT_EDGES.get(from)?.has(to) ?? false;
}

export function assertEnrolmentTransition(from: EnrolmentFrom, to: EnrolmentState): void {
  if (!canEnrolmentTransition(from, to)) throw new InvalidTransitionError('enrolment', from, to);
}
