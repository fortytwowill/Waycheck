import { z } from 'zod';

import { getConfig } from '@/server/config';
import { isValidTwilioSignature } from '@/server/gateway/twilio-signature';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { webDeps } from '@/server/web-deps';

/**
 * Twilio's inbound SMS webhook: the only way a real text enters Waycheck.
 *
 * Everything here is a trust boundary. The request is unauthenticated until the
 * signature is verified, so nothing is read from the body before that check:
 * without it, anyone who learned this URL could post an `OK` as any Traveller
 * and close a Check-in nobody answered.
 *
 * It replies 204 with no body. Waycheck answers through the outbox, never with
 * TwiML, so a reply survives a crash between the state change and the send
 * (invariant 2).
 */

export const dynamic = 'force-dynamic';

/**
 * The fields Waycheck needs. Twilio posts many more; zod at the boundary keeps
 * the handler from reading anything that was not checked.
 */
const inboundSchema = z.object({
  MessageSid: z.string().min(1),
  From: z.string().min(1),
  To: z.string().min(1),
  // An empty body is a real text: it is an unclear reply, not a bad request.
  Body: z.string(),
});

function formToRecord(form: FormData): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      params[key] = value;
    }
  }
  return params;
}

export async function POST(request: Request): Promise<Response> {
  const config = getConfig();

  // The webhook exists only for a Twilio deployment. On a `fake` deployment it
  // is not a route that happens to reject: it is not there at all.
  if (config.smsProvider !== 'twilio' || !config.twilioAuthToken) {
    return new Response(null, { status: 404 });
  }

  const deps = await webDeps();
  const params = formToRecord(await request.formData());

  const valid = isValidTwilioSignature({
    authToken: config.twilioAuthToken,
    signature: request.headers.get('x-twilio-signature'),
    // Twilio signed the URL it was configured with, which behind a proxy is not
    // the URL this process sees. `config.ts` requires PUBLIC_BASE_URL for Twilio.
    url: new URL('/api/sms', config.publicBaseUrl ?? request.url).toString(),
    params,
  });

  if (!valid) {
    // Invariant 1: a rejected request leaves a record. The body is not logged:
    // it is unverified input and may be a Traveller's words.
    deps.log.warn('inbound webhook rejected: the Twilio signature did not verify', {
      hasSignature: request.headers.get('x-twilio-signature') !== null,
    });
    return new Response(null, { status: 403 });
  }

  const parsed = inboundSchema.safeParse(params);

  if (!parsed.success) {
    deps.log.error('inbound webhook rejected: a signed request was missing fields', {
      fields: Object.keys(params).sort().join(','),
    });
    return new Response(null, { status: 400 });
  }

  // `handleInbound` owns everything from here: the unknown sender, the duplicate
  // SID, the transaction and the jobs. This route only proves who is calling.
  await handleInbound(deps, {
    to: parsed.data.To,
    from: parsed.data.From,
    body: parsed.data.Body,
    providerSid: parsed.data.MessageSid,
  });

  return new Response(null, { status: 204 });
}
