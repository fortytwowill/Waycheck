import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import { confirmAwaitingCheckIn } from '@/server/db/repo/check-in';
import { findById } from '@/server/db/repo/message-log';
import {
  voiceCheckInNoneDue,
  voiceCheckInThanks,
  voiceCheckInUnclear,
} from '@/server/domain/messages';
import { spokenReplyTwiml } from '@/server/domain/voice';
import { isValidTwilioSignature } from '@/server/gateway/twilio-signature';
import { createLogger } from '@/server/log';

/**
 * The keypress on a Voice Confirmation. `GLOSSARY.md`: a Check-in is sent by
 * SMS reply, or by keypress on a Voice Confirmation, so this route is the second
 * of the two ways a Traveller answers.
 *
 * It confirms through `confirmAwaitingCheckIn`, the same function the inbound
 * `OK` path uses, rather than its own transition: one way to confirm a Check-in
 * means the two cannot drift apart.
 *
 * The Journey comes from the `message_log` row the call was placed for, never
 * from the query string, so the digits are the only thing the caller supplies.
 */

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  /** Twilio sends the gathered digits. Absent when the gather timed out. */
  Digits: z.string().optional(),
});

/** The key that means "I am safe". One key, named twice in the script. */
const SAFE_DIGIT = '1';

function twiml(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/xml; charset=utf-8' },
  });
}

export async function POST(request: Request): Promise<Response> {
  const config = getConfig();

  if (config.smsProvider !== 'twilio' || !config.twilioAuthToken) {
    return new Response(null, { status: 404 });
  }

  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );

  const form = await request.formData();
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      params[key] = value;
    }
  }

  const url = new URL(request.url);
  const signedUrl = new URL(
    `/api/voice/checkin${url.search}`,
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
    log.warn('voice keypress rejected: the Twilio signature did not verify');
    return new Response(null, { status: 403 });
  }

  const messageId = z.uuid().safeParse(url.searchParams.get('messageId'));
  if (!messageId.success) {
    log.error('voice keypress rejected: no usable messageId');
    return new Response(null, { status: 400 });
  }

  const { db } = getDb(config.databaseUrl);
  const row = await findById(db, messageId.data);

  if (!row?.journeyId || row.purpose !== 'checkin_voice_prompt') {
    log.error('voice keypress rejected: the message is not a Voice Confirmation', {
      messageId: messageId.data,
    });
    return new Response(null, { status: 404 });
  }

  const digits = bodySchema.safeParse(params).data?.Digits;

  if (digits !== SAFE_DIGIT) {
    // Not a confirmation. The call says so and ends; T2 decides whether the
    // Monitor is alerted, so nothing is recorded here.
    log.info('voice keypress was not the confirming digit', {
      journeyId: row.journeyId,
      pressed: digits === undefined ? 'none' : 'other',
    });
    return twiml(spokenReplyTwiml(voiceCheckInUnclear()));
  }

  const confirmed = await confirmAwaitingCheckIn(db, row.journeyId, systemClock.now());

  if (!confirmed) {
    // Usually an `OK` text that landed while the phone was ringing.
    log.info('voice keypress arrived with no Check-in awaiting an answer', {
      journeyId: row.journeyId,
    });
    return twiml(spokenReplyTwiml(voiceCheckInNoneDue()));
  }

  log.info('check-in confirmed by keypress', {
    journeyId: row.journeyId,
    checkInId: confirmed.id,
    seq: confirmed.seq,
  });

  return twiml(spokenReplyTwiml(voiceCheckInThanks()));
}
