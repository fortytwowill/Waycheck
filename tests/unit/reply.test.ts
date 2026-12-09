import { describe, expect, it } from 'vitest';
import { classifyReply } from '@/server/domain/reply';

/**
 * Criterion 8: every row of the table at docs/BACKEND.md:109, including lower
 * case, trailing punctuation and the thumbs-up with a variation selector.
 */
describe('classifyReply', () => {
  // protects: the exact table in docs/BACKEND.md:109
  // fails_when: a class is dropped or two classes overlap
  // no_claim: says nothing about what any class causes to happen
  it.each([
    ['JOURNEY', 'JOURNEY'],
    ['CANCEL', 'CANCEL'],
    ['START', 'START'],
    ['OK', 'OK'],
    ['OKAY', 'OK'],
    ['K', 'OK'],
    ['YES', 'YES'],
    ['Y', 'YES'],
    ['NO', 'NO'],
    ['N', 'NO'],
    ['ARRIVED', 'ARRIVED'],
    ['INCIDENT', 'INCIDENT'],
  ])('classifies %s as %s', (input, expected) => {
    expect(classifyReply(input)).toBe(expected);
  });

  // protects: a driver texting one-handed does not get a re-prompt for case or
  //           a full stop. Every one of these is a confirmed Check-in
  // fails_when: normalisation misses case, whitespace or trailing punctuation,
  //           so a real OK is read as TEXT and the Traveller is flagged
  // no_claim: does not accept OK embedded in a longer sentence
  it.each([
    ['ok', 'OK'],
    ['Ok.', 'OK'],
    ['  okay!  ', 'OK'],
    ['yes,', 'YES'],
    ['arrived.', 'ARRIVED'],
    ['start', 'START'],
    ['journey', 'JOURNEY'],
  ])('classifies %s as %s after normalising', (input, expected) => {
    expect(classifyReply(input)).toBe(expected);
  });

  // protects: phones append U+FE0F to an emoji. Without stripping it the bytes
  //           differ from a bare thumbs-up and the Check-in is missed
  // fails_when: the variation selector is compared as content
  // no_claim: does not accept other emoji, including skin-tone sequences
  it.each([
    ['\u{1F44D}', 'bare thumbs-up'],
    ['\u{1F44D}\u{FE0F}', 'thumbs-up with a variation selector'],
    ['  \u{1F44D}\u{FE0F} ', 'padded with whitespace'],
  ])('classifies %s (%s) as OK', (input) => {
    expect(classifyReply(input)).toBe('OK');
  });

  // protects: anything unrecognised becomes a free answer, which declaration
  //           reads for the current step. It must never be guessed into a command
  // fails_when: a free answer matches a command by prefix or substring, so a
  //           destination called "Okotoks" cancels or confirms something
  // no_claim: does not define declaration's own per-step validation
  it.each([
    ['Calgary', 'a place name'],
    ['Okotoks', 'a place name beginning with OK'],
    ['NOPE', 'a word beginning with NO'],
    ['YELLOWKNIFE', 'a word beginning with Y'],
    ['START THE CAR', 'a command inside a sentence'],
    ['', 'empty'],
    ['7', 'a number'],
  ])('classifies %s (%s) as TEXT', (input) => {
    expect(classifyReply(input)).toBe('TEXT');
  });
});
