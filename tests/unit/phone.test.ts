import { describe, expect, it } from 'vitest';
import { parsePhone } from '@/server/domain/phone';

/**
 * Criterion 5: `phone` normalises valid input to E.164 and rejects junk.
 *
 * The slice sends only to North American test numbers, so this accepts the
 * +1 country code alone. See the shortcut note in phone.ts.
 */
describe('parsePhone', () => {
  // protects: a Traveller enrolled as "403 555 0101" is recognised when they
  //           text in, whatever shape the operator typed
  // fails_when: a formatting character reaches the comparison, so an enrolled
  //           number fails to match an inbound one and the sender looks unknown
  // no_claim: says nothing about numbers outside the +1 country code
  it.each([
    ['+14035550101', 'already E.164'],
    ['14035550101', 'country code, no plus'],
    ['4035550101', 'bare ten digits'],
    ['403-555-0101', 'dashes'],
    ['(403) 555-0101', 'parentheses and a space'],
    ['403.555.0101', 'dots'],
    ['  +1 403 555 0101  ', 'spaces and surrounding whitespace'],
  ])('normalises %s (%s) to +14035550101', (input) => {
    const result = parsePhone(input);

    expect(result).toEqual({ ok: true, value: '+14035550101' });
  });

  // protects: invariant 8, unknown senders get no reply. Junk must not
  //           normalise into something that accidentally matches a real row
  // fails_when: a short, long or non-numeric string is accepted
  // no_claim: does not prove the number is reachable, only that it is well formed
  it.each([
    ['', 'empty'],
    ['   ', 'whitespace only'],
    ['555', 'too short'],
    ['403555010', 'nine digits'],
    ['40355501012', 'eleven digits without a country code'],
    ['+140355501012', 'twelve digits with one'],
    ['hello', 'letters'],
    ['403-555-010A', 'a letter among the digits'],
    ['+447911123456', 'a valid UK number, outside the slice'],
  ])('rejects %s (%s)', (input) => {
    const result = parsePhone(input);

    expect(result.ok).toBe(false);
  });

  // protects: the NANP forbids 0 and 1 as the first digit of an area code or an
  //           exchange, so these cannot be real numbers and must not enrol
  // fails_when: the first-digit rule is dropped and a bogus number is stored
  // no_claim: does not check the full NANP reserved-prefix list
  it.each([
    ['1035550101', 'area code starts with 0'],
    ['1135550101', 'area code starts with 1'],
    ['4030550101', 'exchange starts with 0'],
    ['4031550101', 'exchange starts with 1'],
  ])('rejects %s (%s)', (input) => {
    const result = parsePhone(input);

    expect(result.ok).toBe(false);
  });

  // protects: the error says which rule failed, so a seed or enrolment script
  //           can report something better than "invalid"
  // fails_when: every rejection collapses to one undifferentiated code
  // no_claim: does not fix the wording of any operator-facing message
  it('names the reason it rejected the input', () => {
    expect(parsePhone('hello')).toEqual({ ok: false, error: { code: 'not_a_number' } });
    expect(parsePhone('555')).toEqual({ ok: false, error: { code: 'wrong_length' } });
    expect(parsePhone('1035550101')).toEqual({ ok: false, error: { code: 'not_nanp' } });
  });
});
