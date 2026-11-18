import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { originAllowed, readJson } from '@/server/console/api';

/**
 * card:
 *   protects: a Console request that changes something comes from the Console's
 *     own origin. The session cookie is SameSite=Lax, so a page on a sibling
 *     origin of the same site can still send it; the origin check is what stops
 *     that page forging a mutation as a signed-in Admin.
 *   fails_when: a mutation from another port, subdomain, site, a `null` origin
 *     or no origin at all is accepted, or the Console's own request (direct or
 *     behind PUBLIC_BASE_URL) is refused
 *   no_claim: does not run a browser; the cookie rules themselves are the
 *     browser's, and the integration test covers the gate end to end
 */

const URL_OF_ROUTE = 'http://console.test:3000/api/console/travellers';

function req(method: string, headers: Record<string, string> = {}): Request {
  return new Request(URL_OF_ROUTE, { method, headers });
}

describe('originAllowed', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('lets a %s through whatever it claims', (method) => {
    expect(originAllowed(req(method), undefined)).toBe(true);
    expect(originAllowed(req(method, { origin: 'http://evil.test:8000' }), undefined)).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('lets a %s from the Console itself through', (method) => {
    expect(originAllowed(req(method, { origin: 'http://console.test:3000' }), undefined)).toBe(true);
  });

  it.each([
    ['another port on the same host', 'http://console.test:8000'],
    ['a sibling subdomain', 'http://evil.console.test:3000'],
    ['another site', 'https://evil.test'],
    ['the same host over https', 'https://console.test:3000'],
    ['a null origin', 'null'],
    ['a malformed origin', 'not a url'],
    ['an empty origin', ''],
    ['an origin with userinfo that parses to the Console', 'http://admin@console.test:3000'],
    ['an origin with a path', 'http://console.test:3000/console'],
    ['two origins joined as a duplicate header', 'http://console.test:3000, http://evil.test'],
    ['the Console as a suffix of another host', 'http://evilconsole.test:3000'],
  ])('refuses a POST from %s', (_name, origin) => {
    expect(originAllowed(req('POST', { origin }), undefined)).toBe(false);
  });

  it('refuses a POST that names no origin at all', () => {
    expect(originAllowed(req('POST'), undefined)).toBe(false);
  });

  it('falls back to the Referer only when there is no Origin header', () => {
    expect(originAllowed(req('POST', { referer: 'http://console.test:3000/console/settings' }), undefined)).toBe(true);
    expect(originAllowed(req('POST', { referer: 'http://console.test:8000/page' }), undefined)).toBe(false);
    // A refused Origin is not rescued by a friendly Referer.
    expect(
      originAllowed(
        req('POST', { origin: 'http://console.test:8000', referer: 'http://console.test:3000/console' }),
        undefined,
      ),
    ).toBe(false);
  });

  it('counts PUBLIC_BASE_URL as the Console behind a proxy that hides the real address', () => {
    const proxied = new Request('http://10.0.0.5:3000/api/console/travellers', {
      method: 'POST',
      headers: { origin: 'https://waycheck.example.com' },
    });
    expect(originAllowed(proxied, 'https://waycheck.example.com')).toBe(true);
    expect(originAllowed(proxied, undefined)).toBe(false);
    expect(originAllowed(proxied, 'https://other.example.com')).toBe(false);
  });
});

describe('readJson', () => {
  const Body = z.object({ name: z.string() });

  function json(contentType: string | undefined): Request {
    return new Request(URL_OF_ROUTE, {
      method: 'POST',
      headers: contentType === undefined ? {} : { 'content-type': contentType },
      body: JSON.stringify({ name: 'Casey' }),
    });
  }

  // protects: a cross-origin page cannot send a body as text/plain, which skips
  //           the browser's preflight; only application/json is read
  // fails_when: a text/plain or untyped body is parsed as JSON
  // no_claim: says nothing about the body's shape, which the schema checks
  it.each([
    'text/plain',
    'application/x-www-form-urlencoded',
    'multipart/form-data',
    'application/jsonfoo',
    'application/json, text/plain',
    'text/plain, application/json',
    undefined,
  ])(
    'refuses a body declared %s with 415',
    async (contentType) => {
      const result = await readJson(json(contentType), Body);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(415);
    },
  );

  it.each(['application/json', 'application/json; charset=utf-8', ' Application/JSON ;charset=utf-8'])(
    'reads a body declared %s',
    async (contentType) => {
      expect(await readJson(json(contentType), Body)).toEqual({ name: 'Casey' });
    },
  );
});
