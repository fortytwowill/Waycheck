import { z } from 'zod';

import { findAwaitingReply } from '@/server/db/repo/check-in';
import { findById } from '@/server/db/repo/message-log';
import { voiceCheckInScript } from '@/server/domain/messages';
import { alertCallTwiml, checkInCallTwiml } from '@/server/domain/voice';
import { companyOfMessageId, twimlResponse, verifyTwilioWebhook } from '@/server/gateway/twilio-webhook';
import { webContext } from '@/server/web-context';

/**
 * What the provider speaks when an alert call connects.
 *
 * The words come from the `message_log` row rather than from the query string,
 * so the URL cannot be edited into making Waycheck say something else. The
 * signature is still checked first: this URL names a message id, and without
 * the check anyone who guessed one could read an alert's contents aloud to
 * themselves.
 *
 * Twilio requests it with POST by default and GET when configured that way, and
 * signs both, so both are handled.
 */

export const dynamic = 'force-dynamic';

const querySchema = z.object({ messageId: z.uuid() });

async function handle(request: Request): Promise<Response> {
  const context = webContext();
  const { config, db, log } = context;

  const verified = await verifyTwilioWebhook(
    request,
    context,
    '/api/voice/script',
    'voice script',
    companyOfMessageId(db),
  );
  if (verified instanceof Response) return verified;

  const parsed = querySchema.safeParse({
    messageId: new URL(request.url).searchParams.get('messageId'),
  });
  if (!parsed.success) {
    log.error('voice script rejected: no usable messageId');
    return new Response(null, { status: 400 });
  }

  const row = await findById(db, parsed.data.messageId);

  if (row?.purpose === 'checkin_voice_prompt' && row.journeyId) {
    // The Traveller's Voice Confirmation: speak, then gather one digit. The
    // sequence comes from the Check-in still awaiting an answer, so a call that
    // connects late asks about the right one.
    const awaiting = await findAwaitingReply(db, row.journeyId);
    const script = voiceCheckInScript({ sequence: awaiting?.seq ?? 0 });
    const actionUrl = new URL(
      `/api/voice/checkin?messageId=${row.id}`,
      config.publicBaseUrl ?? request.url,
    ).toString();

    log.info('voice Check-in script served', { messageId: row.id, seq: awaiting?.seq });
    return twimlResponse(checkInCallTwiml({ script, actionUrl }));
  }

  if (!row || row.channel !== 'voice') {
    // Invariant 1: the call is already connected, so silence would be a
    // Monitor's phone ringing and saying nothing. The log says why.
    log.error('voice script asked for a row that is not a voice message', {
      messageId: parsed.data.messageId,
      found: row !== undefined,
    });
    return new Response(null, { status: 404 });
  }

  log.info('voice script served', { messageId: row.id, purpose: row.purpose });
  return twimlResponse(alertCallTwiml(row.body));
}

export { handle as GET, handle as POST };
