/**
 * Headers that keep a browser or a proxy from storing an answer. Every API
 * answer here is personal or live data, so none of them may be cached.
 */
export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** A JSON answer that must not be cached. */
export function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}
