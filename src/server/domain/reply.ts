/**
 * Classifies one inbound text. The table is docs/BACKEND.md:109.
 *
 * Matching is exact after normalisation, never by prefix or substring. A
 * destination of "Okotoks" must not read as OK, and "NOPE" must not read as NO,
 * because during declaration a free answer is the expected input and a wrong
 * match would confirm a Check-in the Traveller never sent.
 */

export type ReplyClass =
  | 'JOURNEY'
  | 'CANCEL'
  | 'START'
  | 'OK'
  | 'YES'
  | 'NO'
  | 'ARRIVED'
  | 'INCIDENT'
  | 'TEXT';

const THUMBS_UP = '\u{1F44D}';

const CLASSES: ReadonlyMap<string, ReplyClass> = new Map([
  ['JOURNEY', 'JOURNEY'],
  ['CANCEL', 'CANCEL'],
  ['START', 'START'],
  ['OK', 'OK'],
  ['OKAY', 'OK'],
  ['K', 'OK'],
  [THUMBS_UP, 'OK'],
  ['YES', 'YES'],
  ['Y', 'YES'],
  ['NO', 'NO'],
  ['N', 'NO'],
  ['ARRIVED', 'ARRIVED'],
  ['INCIDENT', 'INCIDENT'],
] satisfies readonly (readonly [string, ReplyClass])[]);

/** Variation selectors a phone keyboard appends to an emoji. */
const VARIATION_SELECTORS = /[︎️]/g;
const TRAILING_PUNCTUATION = /[\s!.,;:?]+$/;

export function normaliseReply(input: string): string {
  return input
    .normalize('NFKC')
    .replace(VARIATION_SELECTORS, '')
    .trim()
    .toUpperCase()
    .replace(TRAILING_PUNCTUATION, '');
}

export function classifyReply(input: string): ReplyClass {
  return CLASSES.get(normaliseReply(input)) ?? 'TEXT';
}
