import { describe, expect, it } from 'vitest';

import { loadConfig } from '@/server/config';
import { fallbackKey, nextEscalation } from '@/server/domain/delivery';
import { alertCallTwiml, escapeXml, voiceScriptUrl } from '@/server/domain/voice';

/**
 * Card: the escalation ladder in `SPEC.md` Reliability 2, and the document the
 * provider speaks from.
 *
 * The XML escaping has its own cases because an alert carries a Traveller's own
 * words: a name with an ampersand would otherwise produce a document the
 * provider refuses, and a Monitor's phone would ring and say nothing.
 */

const BASE = { DATABASE_URL: 'postgres://x/y' } as const;

describe('nextEscalation', () => {
  const BASE = 'monitor_alert_missed_checkin:abc';

  it('starts with one SMS retry', () => {
    expect(nextEscalation(BASE, 0)).toEqual({ kind: 'sms_retry' });
  });

  it('switches channel after the SMS retry', () => {
    expect(nextEscalation(`${BASE}:retry`, 0)).toEqual({ kind: 'voice_call' });
  });

  it('ends at the Undelivered Alert after the call when no Fallback is configured', () => {
    expect(nextEscalation(`${BASE}:retry:voice`, 0)).toEqual({ kind: 'undelivered_alert' });
  });

  it('tries the first Fallback after the call when one is configured', () => {
    expect(nextEscalation(`${BASE}:retry:voice`, 2)).toEqual({ kind: 'fallback', position: 1 });
  });

  it('gives a Fallback all three channels before the next person', () => {
    expect(nextEscalation(`${BASE}:f1`, 2)).toEqual({ kind: 'sms_retry' });
    expect(nextEscalation(`${BASE}:f1:retry`, 2)).toEqual({ kind: 'voice_call' });
    expect(nextEscalation(`${BASE}:f1:retry:voice`, 2)).toEqual({
      kind: 'fallback',
      position: 2,
    });
  });

  it('ends the ladder once the Fallback list runs out', () => {
    expect(nextEscalation(`${BASE}:f2:retry:voice`, 2)).toEqual({ kind: 'undelivered_alert' });
  });

  it('treats a row with no dedupe key as the end of the ladder', () => {
    // Nothing can be made idempotent without a key, so another attempt could
    // duplicate. Telling the operator is the safe direction.
    expect(nextEscalation(null, 3)).toEqual({ kind: 'undelivered_alert' });
  });
});

describe('fallbackKey', () => {
  const BASE = 'monitor_alert_missed_checkin:abc';

  it('builds the first attempt to a Fallback from the base key', () => {
    expect(fallbackKey(`${BASE}:retry:voice`, 1)).toBe(`${BASE}:f1`);
  });

  it('replaces the previous Fallback rather than nesting it', () => {
    // Nesting would make the key grow with every person and break the parse.
    expect(fallbackKey(`${BASE}:f1:retry:voice`, 2)).toBe(`${BASE}:f2`);
  });
});

describe('voiceScriptUrl', () => {
  it('builds the URL from PUBLIC_BASE_URL, not from a request', () => {
    const config = loadConfig({
      ...BASE,
      SMS_PROVIDER: 'twilio',
      MAPS_PROVIDER: 'google',
      WAYCHECK_CREDENTIALS_KEY: 'test-credentials-key-of-16-plus-chars',
      PUBLIC_BASE_URL: 'https://waycheck.example.com',
    });

    expect(voiceScriptUrl(config, 'abc-123')).toBe(
      'https://waycheck.example.com/api/voice/script?messageId=abc-123',
    );
  });
});

describe('escapeXml', () => {
  it('escapes all five reserved characters', () => {
    expect(escapeXml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&apos;');
  });

  it('escapes an ampersand in a Company name without mangling the rest', () => {
    expect(escapeXml('Smith & Sons')).toBe('Smith &amp; Sons');
  });

  it('leaves ordinary text alone', () => {
    expect(escapeXml('Taylor did not answer check-in 1.')).toBe(
      'Taylor did not answer check-in 1.',
    );
  });
});

describe('alertCallTwiml', () => {
  it('speaks the alert twice, so a late answer still hears it', () => {
    const xml = alertCallTwiml('Waycheck ALERT: call Taylor.');

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Response>')).toBe(true);
    expect(xml.endsWith('</Response>')).toBe(true);
    expect(xml.match(/<Say/g)).toHaveLength(2);
    expect(xml).toContain('<Pause length="1"/>');
  });

  it('escapes the alert text inside the document', () => {
    const xml = alertCallTwiml('Call Smith & Sons <now>');

    expect(xml).toContain('Smith &amp; Sons &lt;now&gt;');
    expect(xml).not.toContain('<now>');
  });
});
