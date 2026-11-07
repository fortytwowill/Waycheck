import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import { findAwaitingReply } from '@/server/db/repo/check-in';
import { findById } from '@/server/db/repo/message-log';
import { voiceCheckInScript } from '@/server/domain/messages';
import { alertCallTwiml, checkInCallTwiml } from '@/server/domain/voice';
import { isValidTwilioSignature } from '@/server/gateway/twilio-signature';
import { createLogger } from '@/server/log';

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

/** TwiML, not JSON. The provider refuses anything else. */
function twiml(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/xml; charset=utf-8' },
  });
}

async function handle(request: Request, params: Record<string, string>): Promise<Response> {
  const config = getConfig();

  if (config.smsProvider !== 'twilio' || !config.twilioAuthToken) {
    return new Response(null, { status: 404 });
  }

  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );

  const url = new URL(request.url);
  const signedUrl = new URL(
    `/api/voice/script${url.search}`,
    config.publicBaseUrl ?? request.url,
  ).toString();

  if (
    !isValidTwilioSignature({
      authToken: config.twilioAuthToken,
      signature: request.headers.get('x-twilio-signature'),
      url: signedUrl,
      params,
    })
  ) {
    log.warn('voice script rejected: the Twilio signature did not verify');
    return new Response(null, { status: 403 });
  }

  const parsed = querySchema.safeParse({ messageId: url.searchParams.get('messageId') });
  if (!parsed.success) {
    log.error('voice script rejected: no usable messageId');
    return new Response(null, { status: 400 });
  }

  const { db } = getDb(config.databaseUrl);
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
    return twiml(checkInCallTwiml({ script, actionUrl }));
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
  return twiml(alertCallTwiml(row.body));
}

export async function POST(request: Request): Promise<Response> {
  const form = await request.formData();
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      params[key] = value;
    }
  }
  return handle(request, params);
}

/** Twilio signs a GET over the URL alone, with no parameters. */
export async function GET(request: Request): Promise<Response> {
  return handle(request, {});
}
