import { z } from 'zod';

import { verifyTwilioWebhook } from '@/server/gateway/twilio-webhook';
import { findCompanyBySmsNumber } from '@/server/db/repo/person';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { webContext } from '@/server/web-context';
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

export async function POST(request: Request): Promise<Response> {
  const context = webContext();
  const verified = await verifyTwilioWebhook(
    request,
    context,
    '/api/sms',
    'inbound webhook',
    async (params) => {
      if (!params.To) return undefined;
      return (await findCompanyBySmsNumber(context.db, params.To))?.id;
    },
  );
  if (verified instanceof Response) return verified;

  const parsed = inboundSchema.safeParse(verified.params);

  if (!parsed.success) {
    context.log.error('inbound webhook rejected: a signed request was missing fields', {
      fields: Object.keys(verified.params).sort().join(','),
    });
    return new Response(null, { status: 400 });
  }

  // `handleInbound` owns everything from here: the unknown sender, the duplicate
  // SID, the transaction and the jobs. This route only proves who is calling.
  await handleInbound(await webDeps(), {
    to: parsed.data.To,
    from: parsed.data.From,
    body: parsed.data.Body,
    providerSid: parsed.data.MessageSid,
  });

  return new Response(null, { status: 204 });
}
