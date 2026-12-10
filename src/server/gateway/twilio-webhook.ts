import { z } from 'zod';

import { openCredential } from '../crypto/credentials';
import type { Database } from '../db/client';
import { findCredential } from '../db/repo/credential';
import { findById } from '../db/repo/message-log';
import type { WebContext } from '../web-context';
import { isValidTwilioSignature } from './twilio-signature';

/**
 * What every Twilio webhook route does before it reads a field: refuse unless
 * this deployment sends through Twilio, read the form, find the Company the
 * request is about, and check the signature with that Company's own token.
 *
 * The token is chosen by the request's subject, never by a field Twilio sends:
 * `AccountSid` is not trusted for this. A request about Company B is therefore
 * checked against Company B's token, and Company A's token cannot sign it.
 *
 * Everything after that, including which fields to trust, is the route's.
 */

export interface VerifiedTwilioRequest {
  /** The form fields, all strings. Empty for a GET: Twilio signs a GET over the URL alone. */
  readonly params: Readonly<Record<string, string>>;
  /** The Company the request is about. Its saved token signed the request. */
  readonly companyId: string;
}

/**
 * Names the Company a request is about, from its fields or its query string.
 * Undefined when no Company matches, which the caller refuses.
 */
export type CompanyOfRequest = (
  params: Readonly<Record<string, string>>,
  query: URLSearchParams,
) => Promise<string | undefined>;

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
 * The Company's saved Twilio token, opened for checking a signature. Undefined
 * when none is saved or it cannot be opened, and the request is then refused.
 */
async function savedAuthToken(
  context: WebContext,
  companyId: string,
  what: string,
): Promise<string | undefined> {
  const credential = await findCredential(context.db, companyId);
  if (!credential?.twilioAuthTokenEncrypted) {
    context.log.warn(`${what} rejected: the Company has no Twilio token saved`, { companyId });
    return undefined;
  }
  try {
    return openCredential(context.config, credential.twilioAuthTokenEncrypted);
  } catch (error: unknown) {
    context.log.error(`${what} rejected: the saved Twilio token could not be opened`, {
      companyId,
      error,
    });
    return undefined;
  }
}

/**
 * The verified request, or the response to send back as-is.
 *
 * @param path      The route's own path. Twilio signed the URL it was configured
 *                  with, which behind a proxy is not the URL this process sees,
 *                  so it is rebuilt on `PUBLIC_BASE_URL` (`config.ts` requires it
 *                  for Twilio) with the request's query string kept.
 * @param what      Names the route in the log line a rejection leaves (invariant
 *                  1). The body is never logged: it is unverified input.
 * @param companyOf Finds the Company the request is about (see CompanyOfRequest).
 */
export async function verifyTwilioWebhook(
  request: Request,
  context: WebContext,
  path: string,
  what: string,
  companyOf: CompanyOfRequest,
): Promise<VerifiedTwilioRequest | Response> {
  const { config, log } = context;

  // The webhook exists only for a Twilio deployment. On a `fake` deployment it
  // is not a route that happens to reject: it is not there at all.
  if (config.smsProvider !== 'twilio') {
    return new Response(null, { status: 404 });
  }

  const params = request.method === 'GET' ? {} : formToRecord(await request.formData());
  const signature = request.headers.get('x-twilio-signature');
  const query = new URL(request.url).searchParams;

  const companyId = await companyOf(params, query);
  if (!companyId) {
    log.warn(`${what} rejected: no Company matches this request`, {
      hasSignature: signature !== null,
    });
    return new Response(null, { status: 403 });
  }

  const authToken = await savedAuthToken(context, companyId, what);
  if (authToken === undefined) {
    return new Response(null, { status: 403 });
  }

  const valid = isValidTwilioSignature({
    authToken,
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

  return { params, companyId };
}

/**
 * The Company a voice route is about: the one its message row was written for,
 * named by the `messageId` in the query string.
 */
export function companyOfMessageId(db: Database): CompanyOfRequest {
  return async (_params, query) => {
    const messageId = z.uuid().safeParse(query.get('messageId'));
    if (!messageId.success) return undefined;
    return (await findById(db, messageId.data))?.companyId;
  };
}

/** TwiML, not JSON. The provider refuses anything else. */
export function twimlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/xml; charset=utf-8' },
  });
}

