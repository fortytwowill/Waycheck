import type { WebContext } from '../web-context';
import { isValidTwilioSignature } from './twilio-signature';

/**
 * What every Twilio webhook route does before it reads a field: refuse unless
 * this deployment sends through Twilio, read the form, and check the signature
 * over the URL Twilio was configured with.
 *
 * Everything after that, including which fields to trust, is the route's.
 */

export interface VerifiedTwilioRequest {
  /** The form fields, all strings. Empty for a GET: Twilio signs a GET over the URL alone. */
  readonly params: Readonly<Record<string, string>>;
}

function formToRecord(form: FormData): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      params[key] = value;
    }
  }
  return params;
}

/**
 * The verified request, or the response to send back as-is.
 *
 * @param path   The route's own path. Twilio signed the URL it was configured
 *               with, which behind a proxy is not the URL this process sees, so
 *               it is rebuilt on `PUBLIC_BASE_URL` (`config.ts` requires it for
 *               Twilio) with the request's query string kept.
 * @param what   Names the route in the log line a rejection leaves (invariant 1).
 *               The body is never logged: it is unverified input.
 */
export async function verifyTwilioWebhook(
  request: Request,
  { config, log }: WebContext,
  path: string,
  what: string,
): Promise<VerifiedTwilioRequest | Response> {
  // The webhook exists only for a Twilio deployment. On a `fake` deployment it
  // is not a route that happens to reject: it is not there at all.
  if (config.smsProvider !== 'twilio' || !config.twilioAuthToken) {
    return new Response(null, { status: 404 });
  }

  const params = request.method === 'GET' ? {} : formToRecord(await request.formData());
  const signature = request.headers.get('x-twilio-signature');

  const valid = isValidTwilioSignature({
    authToken: config.twilioAuthToken,
    signature,
    url: new URL(`${path}${new URL(request.url).search}`, config.publicBaseUrl ?? request.url).toString(),
    params,
  });

  if (!valid) {
    log.warn(`${what} rejected: the Twilio signature did not verify`, {
      hasSignature: signature !== null,
    });
    return new Response(null, { status: 403 });
  }

  return { params };
}

/** TwiML, not JSON. The provider refuses anything else. */
export function twimlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/xml; charset=utf-8' },
  });
}
