import type { PersonRole } from '@/server/db/schema';

export interface InvitedJson {
  readonly enrolmentId: string;
  readonly role: PersonRole;
  readonly invitedPhone: string | null;
  readonly invitedEmail: string | null;
  readonly linkSentAt: string;
  readonly expiresAt: string;
  readonly expired: boolean;
}

export interface SubmittedJson {
  readonly enrolmentId: string;
  readonly role: PersonRole;
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  /** Null for a Monitor or Approver: their form has no emergency contact. */
  readonly emergencyContactName: string | null;
  readonly emergencyContactPhone: string | null;
  readonly emergencyContactRelationship: string | null;
  readonly submittedAt: string;
}

export interface TravellerJson {
  readonly personId: string;
  readonly name: string;
  readonly phone: string;
  readonly email: string | null;
  readonly emergencyContactName: string | null;
  readonly emergencyContactPhone: string | null;
  readonly emergencyContactRelationship: string | null;
}

/** What a Monitor or Approver sees of a Traveller: no email. */
export interface TravellerSummaryJson {
  readonly personId: string;
  readonly name: string;
  readonly phone: string;
  readonly emergencyContactName: string | null;
  readonly emergencyContactPhone: string | null;
  readonly emergencyContactRelationship: string | null;
}

export type TravellersJson =
  | {
      readonly manage: true;
      readonly invited: readonly InvitedJson[];
      readonly submitted: readonly SubmittedJson[];
      readonly travellers: readonly TravellerJson[];
    }
  | { readonly manage: false; readonly travellers: readonly TravellerSummaryJson[] };

export const ROLE_LABEL: Readonly<Record<PersonRole, string>> = {
  traveller: 'Traveller',
  monitor: 'Monitor',
  approver: 'Approver',
};

/** `Name (relationship), phone`, or a dash for a Traveller enrolled before the form existed. */
export function emergencyContactText(who: {
  readonly emergencyContactName: string | null;
  readonly emergencyContactPhone: string | null;
  readonly emergencyContactRelationship: string | null;
}): string {
  if (who.emergencyContactName === null) return '—';
  return `${who.emergencyContactName} (${who.emergencyContactRelationship ?? ''}), ${who.emergencyContactPhone ?? ''}`;
}
