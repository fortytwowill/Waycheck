import { describe, expect, it } from 'vitest';

import {
  enrolmentUrl,
  parseEnrolmentSubmission,
  parseInvite,
  parseTravellerEdit,
} from '@/server/domain/enrolment';

/**
 * card:
 *   protects: the exact sentences a Traveller, a Monitor, an Approver and an
 *     Admin see when an enrolment field is wrong, the role rules (a Monitor or
 *     Approver form has no emergency contact but needs the duties tick, and an
 *     invitation names its role), and the normalisation (E.164 phone,
 *     lower-case email) that the person row's exact-match gate depends on
 *   fails_when: a bad field is accepted, the wrong message is returned for it,
 *     a Monitor or Approver is enrolled without accepting the duties, an
 *     invitation with no valid role goes through, or a number is stored in a
 *     form handleInbound could not match
 *   no_claim: does not prove the routes pass these messages to the client
 */

const valid = {
  name: ' Riley Rookie ',
  phone: '403 555 0120',
  email: 'Riley@Example.COM',
  emergencyContactName: 'Sam Rookie',
  emergencyContactPhone: '(403) 555-0199',
  emergencyContactRelationship: 'Spouse',
  consent: true,
};

function message(raw: unknown): string | undefined {
  const parsed = parseEnrolmentSubmission(raw, 'traveller');
  return parsed.ok ? undefined : parsed.error;
}

describe('enrolmentUrl', () => {
  it('joins the base and token, tolerating a trailing slash and an unset base', () => {
    expect(enrolmentUrl('https://w.example/', 'abc')).toBe('https://w.example/enrol/abc');
    expect(enrolmentUrl('https://w.example', 'abc')).toBe('https://w.example/enrol/abc');
    expect(enrolmentUrl(undefined, 'abc')).toBe('http://localhost:3000/enrol/abc');
  });
});

describe('parseEnrolmentSubmission', () => {
  it('normalises a valid form', () => {
    const parsed = parseEnrolmentSubmission(valid, 'traveller');
    expect(parsed).toEqual({
      ok: true,
      value: {
        name: 'Riley Rookie',
        phone: '+14035550120',
        email: 'riley@example.com',
        emergencyContact: { name: 'Sam Rookie', phone: '+14035550199', relationship: 'Spouse' },
      },
    });
  });

  it.each([
    ['name', { name: 'R' }, 'Enter your full name.'],
    ['phone', { phone: '12' }, 'Enter your mobile number with its area code, for example 403 555 0123.'],
    ['email', { email: 'nope' }, 'Enter a valid email address.'],
    ['contact name', { emergencyContactName: '' }, 'Enter your emergency contact’s name.'],
    [
      'contact phone',
      { emergencyContactPhone: '999' },
      'Enter your emergency contact’s number with its area code.',
    ],
    [
      'contact phone equal to own',
      { emergencyContactPhone: '+1 403 555 0120' },
      'Your emergency contact needs a different number from yours.',
    ],
    [
      'relationship',
      { emergencyContactRelationship: 'x' },
      'Say how your emergency contact is related to you, for example spouse or friend.',
    ],
    [
      'consent',
      { consent: false },
      'Please agree to receive texts and calls so Waycheck can check on you.',
    ],
  ])('refuses a bad %s with its own message', (_label, patch, expected) => {
    expect(message({ ...valid, ...patch })).toBe(expected);
  });

  it('refuses a body that is not an object', () => {
    expect(message('hello')).toBe('Fill in every field.');
    expect(message(null)).toBe('Fill in every field.');
  });

  it('reports the first failure when several fields are wrong', () => {
    expect(message({ ...valid, name: '', consent: false })).toBe('Enter your full name.');
  });
});

describe('parseTravellerEdit', () => {
  const edit = { name: 'Riley Rookie', phone: '403 555 0120' };

  it('treats empty emergency fields and email as none', () => {
    expect(parseTravellerEdit({ ...edit, email: '', emergencyContactName: '' })).toEqual({
      ok: true,
      value: { name: 'Riley Rookie', phone: '+14035550120', email: null, emergencyContact: null },
    });
  });

  it('refuses a partly filled emergency contact', () => {
    const parsed = parseTravellerEdit({ ...edit, emergencyContactName: 'Sam Rookie' });
    expect(parsed).toEqual({
      ok: false,
      error: 'Enter the emergency contact’s name, number and relationship, or leave all three empty.',
    });
  });

  it('accepts a full emergency contact', () => {
    const parsed = parseTravellerEdit({
      ...edit,
      emergencyContactName: 'Sam Rookie',
      emergencyContactPhone: '403 555 0199',
      emergencyContactRelationship: 'Partner',
    });
    expect(parsed.ok && parsed.value.emergencyContact).toEqual({
      name: 'Sam Rookie',
      phone: '+14035550199',
      relationship: 'Partner',
    });
  });
});

describe('parseEnrolmentSubmission for a Monitor or an Approver', () => {
  const contactForm = {
    name: 'Casey Cover',
    phone: '403 555 0140',
    email: 'Casey@Example.com',
    consent: true,
    duties: true,
  };

  it('normalises the form and carries no emergency contact', () => {
    expect(parseEnrolmentSubmission(contactForm, 'monitor')).toEqual({
      ok: true,
      value: { name: 'Casey Cover', phone: '+14035550140', email: 'casey@example.com', emergencyContact: null },
    });
  });

  it('refuses a form that does not accept the duties', () => {
    expect(parseEnrolmentSubmission({ ...contactForm, duties: false }, 'monitor')).toEqual({
      ok: false,
      error: 'Please confirm you accept the responsibilities above.',
    });
  });

  it('refuses a form that does not agree to be messaged', () => {
    expect(parseEnrolmentSubmission({ ...contactForm, consent: false }, 'approver')).toEqual({
      ok: false,
      error: 'Please agree to receive messages from Waycheck so it can reach you.',
    });
  });
});

describe('parseInvite', () => {
  it('needs a phone or an email', () => {
    expect(parseInvite({ role: 'traveller', phone: '', email: '' })).toEqual({
      ok: false,
      error: 'Enter a mobile number, an email, or both.',
    });
  });

  it('accepts an email alone and lower-cases it', () => {
    expect(parseInvite({ role: 'traveller', phone: '', email: 'New.Traveller@Example.com' })).toEqual({
      ok: true,
      value: { role: 'traveller', phone: null, email: 'new.traveller@example.com' },
    });
  });

  it('refuses a bad phone', () => {
    expect(parseInvite({ role: 'traveller', phone: '12', email: '' })).toEqual({
      ok: false,
      error: 'Enter the mobile number with its area code, for example 403 555 0123.',
    });
  });

  it('refuses a missing or unknown role', () => {
    expect(parseInvite({ role: 'boss', phone: '4035550140' })).toEqual({
      ok: false,
      error: 'Choose who you are inviting: a Traveller, a Monitor or an Approver.',
    });
    expect(parseInvite({ phone: '4035550140' }).ok).toBe(false);
  });

  it('carries the chosen role', () => {
    expect(parseInvite({ role: 'approver', email: 'A@B.co' })).toEqual({
      ok: true,
      value: { role: 'approver', phone: null, email: 'a@b.co' },
    });
  });
});
