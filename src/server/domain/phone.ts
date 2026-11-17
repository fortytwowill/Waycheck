import { err, ok, type Result } from './result';

/**
 * Phone numbers are stored and compared in E.164 and nothing else. Invariant 8
 * turns on an exact match: an inbound number that does not equal an enrolled
 * one gets no reply, so a stored number carrying a dash or a space would make a
 * real Traveller invisible.
 *
 * shortcut: +1 (North American Numbering Plan) only, because the slice sends to
 * Canadian test numbers. Upgrade to libphonenumber-js when a Company outside
 * the NANP enrols.
 */

export type PhoneErrorCode = 'not_a_number' | 'wrong_length' | 'not_nanp';

export interface PhoneError {
  readonly code: PhoneErrorCode;
}

/** The shape `parsePhone` stores: `+`, a non-zero digit, then 7 to 14 more digits. */
export const E164 = /^\+[1-9]\d{7,14}$/;

const NANP_DIGITS = 10;
/** The NANP forbids 0 and 1 as the leading digit of an area code or an exchange. */
const NANP_LEADING = /^[2-9]/;

export function parsePhone(input: string): Result<string, PhoneError> {
  const stripped = input.replace(/[\s()\-.]/g, '');
  if (stripped.length === 0) return err({ code: 'not_a_number' });

  const digits = stripped.startsWith('+') ? stripped.slice(1) : stripped;
  if (!/^\d+$/.test(digits)) return err({ code: 'not_a_number' });

  const national = digits.length === NANP_DIGITS + 1 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (national.length !== NANP_DIGITS) return err({ code: 'wrong_length' });

  const areaCode = national.slice(0, 3);
  const exchange = national.slice(3, 6);
  if (!NANP_LEADING.test(areaCode) || !NANP_LEADING.test(exchange)) {
    return err({ code: 'not_nanp' });
  }

  return ok(`+1${national}`);
}
