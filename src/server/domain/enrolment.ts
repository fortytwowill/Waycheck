import { z } from 'zod';
import type { PersonRole } from '../db/schema';
import { parsePhone } from './phone';
import { err, ok, type Result } from './result';

/**
 * Parsing for the three things a person types during Enrolment: an Admin's
 * invitation, the Traveller's own form, and an Admin's edit. Each returns the
 * exact sentence the screen shows, so the service passes it straight through.
 */

/** Same fallback as src/server/auth.ts, so a link and a sign-in agree on the host. */
export function publicBase(publicBaseUrl: string | undefined): string {
  return (publicBaseUrl ?? 'http://localhost:3000').replace(/\/$/, '');
}

export function enrolmentUrl(publicBaseUrl: string | undefined, token: string): string {
  return `${publicBase(publicBaseUrl)}/enrol/${token}`;
}

export interface EmergencyContact {
  readonly name: string;
  readonly phone: string;
  readonly relationship: string;
}

export interface TravellerDetails {
  readonly name: string;
  readonly phone: string;
  readonly email: string | null;
  readonly emergencyContact: EmergencyContact | null;
}

export interface EnrolmentSubmission {
  readonly name: string;
  readonly phone: string;
  readonly email: string;
  /** Set for a Traveller, null for a Monitor or Approver. */
  readonly emergencyContact: EmergencyContact | null;
}

export const ROLE_NAME: Readonly<Record<PersonRole, string>> = {
  traveller: 'Traveller',
  monitor: 'Monitor',
  approver: 'Approver',
};

export function withArticle(role: PersonRole): string {
  return role === 'approver' ? 'an Approver' : `a ${ROLE_NAME[role]}`;
}

const EMAIL_MAX = 200;

const MSG = {
  name: 'Enter your full name.',
  phone: 'Enter your mobile number with its area code, for example 403 555 0123.',
  email: 'Enter a valid email address.',
  contactName: 'Enter your emergency contact’s name.',
  contactPhone: 'Enter your emergency contact’s number with its area code.',
  contactSame: 'Your emergency contact needs a different number from yours.',
  relationship: 'Say how your emergency contact is related to you, for example spouse or friend.',
  consent: 'Please agree to receive texts and calls so Waycheck can check on you.',
  contactConsent: 'Please agree to receive messages from Waycheck so it can reach you.',
  duties: 'Please confirm you accept the responsibilities above.',
  inviteRole: 'Choose who you are inviting: a Traveller, a Monitor or an Approver.',
  fillIn: 'Fill in every field.',
  contactAllOrNone: 'Enter the emergency contact’s name, number and relationship, or leave all three empty.',
} as const;

function text(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  return typeof value === 'string' ? value.trim() : '';
}

function between(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max;
}

function email(value: string): string | null {
  const lower = value.toLowerCase();
  return lower.length <= EMAIL_MAX && z.email().safeParse(lower).success ? lower : null;
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/** Name, phone and emergency contact, shared by the form and the Admin's edit. */
function contact(
  raw: Record<string, unknown>,
  phone: string,
): Result<EmergencyContact, string> {
  const name = text(raw, 'emergencyContactName');
  if (!between(name, 2, 100)) return err(MSG.contactName);
  const contactPhone = parsePhone(text(raw, 'emergencyContactPhone'));
  if (!contactPhone.ok) return err(MSG.contactPhone);
  if (contactPhone.value === phone) return err(MSG.contactSame);
  const relationship = text(raw, 'emergencyContactRelationship');
  if (!between(relationship, 2, 50)) return err(MSG.relationship);
  return ok({ name, phone: contactPhone.value, relationship });
}

export function parseEnrolmentSubmission(raw: unknown, role: PersonRole): Result<EnrolmentSubmission, string> {
  const r = asRecord(raw);
  if (!r) return err(MSG.fillIn);

  const name = text(r, 'name');
  if (!between(name, 2, 100)) return err(MSG.name);
  const phone = parsePhone(text(r, 'phone'));
  if (!phone.ok) return err(MSG.phone);
  const mail = email(text(r, 'email'));
  if (mail === null) return err(MSG.email);
  if (role !== 'traveller') {
    if (r['consent'] !== true) return err(MSG.contactConsent);
    if (r['duties'] !== true) return err(MSG.duties);
    return ok({ name, phone: phone.value, email: mail, emergencyContact: null });
  }
  const emergencyContact = contact(r, phone.value);
  if (!emergencyContact.ok) return emergencyContact;
  if (r['consent'] !== true) return err(MSG.consent);

  return ok({ name, phone: phone.value, email: mail, emergencyContact: emergencyContact.value });
}

export function parseTravellerEdit(raw: unknown): Result<TravellerDetails, string> {
  const r = asRecord(raw);
  if (!r) return err(MSG.fillIn);

  const name = text(r, 'name');
  if (!between(name, 2, 100)) return err(MSG.name);
  const phone = parsePhone(text(r, 'phone'));
  if (!phone.ok) return err(MSG.phone);
  const rawEmail = text(r, 'email');
  const mail = rawEmail === '' ? null : email(rawEmail);
  if (rawEmail !== '' && mail === null) return err(MSG.email);

  const filled = ['emergencyContactName', 'emergencyContactPhone', 'emergencyContactRelationship'].filter(
    (key) => text(r, key) !== '',
  ).length;
  if (filled === 0) return ok({ name, phone: phone.value, email: mail, emergencyContact: null });
  if (filled < 3) return err(MSG.contactAllOrNone);

  const emergencyContact = contact(r, phone.value);
  if (!emergencyContact.ok) return emergencyContact;
  return ok({ name, phone: phone.value, email: mail, emergencyContact: emergencyContact.value });
}

export function parseInvite(
  raw: unknown,
): Result<{ role: PersonRole; phone: string | null; email: string | null }, string> {
  const r = asRecord(raw) ?? {};
  const role = r['role'];
  if (role !== 'traveller' && role !== 'monitor' && role !== 'approver') return err(MSG.inviteRole);
  const rawPhone = text(r, 'phone');
  const rawEmail = text(r, 'email');
  if (rawPhone === '' && rawEmail === '') return err('Enter a mobile number, an email, or both.');

  let phone: string | null = null;
  if (rawPhone !== '') {
    const parsed = parsePhone(rawPhone);
    if (!parsed.ok) return err('Enter the mobile number with its area code, for example 403 555 0123.');
    phone = parsed.value;
  }
  let mail: string | null = null;
  if (rawEmail !== '') {
    mail = email(rawEmail);
    if (mail === null) return err(MSG.email);
  }
  return ok({ role, phone, email: mail });
}
