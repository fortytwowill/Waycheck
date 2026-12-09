import { z } from 'zod';

import { confirmAwaitingCheckIn } from '@/server/db/repo/check-in';
import { findById } from '@/server/db/repo/message-log';
import {
  voiceCheckInNoneDue,
  voiceCheckInThanks,
  voiceCheckInUnclear,
} from '@/server/domain/messages';
import { spokenReplyTwiml } from '@/server/domain/voice';
import { companyOfMessageId, twimlResponse, verifyTwilioWebhook } from '@/server/gateway/twilio-webhook';
import { webContext } from '@/server/web-context';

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

export async function POST(request: Request): Promise<Response> {
  const context = webContext();
  const { db, clock, log } = context;

  const verified = await verifyTwilioWebhook(
    request,
    context,
    '/api/voice/checkin',
    'voice keypress',
    companyOfMessageId(db),
  );
  if (verified instanceof Response) return verified;

  const messageId = z.uuid().safeParse(new URL(request.url).searchParams.get('messageId'));
  if (!messageId.success) {
    log.error('voice keypress rejected: no usable messageId');
    return new Response(null, { status: 400 });
  }

  const row = await findById(db, messageId.data);

  if (!row?.journeyId || row.purpose !== 'checkin_voice_prompt') {
    log.error('voice keypress rejected: the message is not a Voice Confirmation', {
      messageId: messageId.data,
    });
    return new Response(null, { status: 404 });
  }

  const digits = bodySchema.safeParse(verified.params).data?.Digits;

  if (digits !== SAFE_DIGIT) {
    // Not a confirmation. The call says so and ends; T2 decides whether the
    // Monitor is alerted, so nothing is recorded here.
    log.info('voice keypress was not the confirming digit', {
      journeyId: row.journeyId,
      pressed: digits === undefined ? 'none' : 'other',
    });
    return twimlResponse(spokenReplyTwiml(voiceCheckInUnclear()));
  }

  const confirmed = await confirmAwaitingCheckIn(db, row.journeyId, clock.now());

  if (!confirmed) {
    // Usually an `OK` text that landed while the phone was ringing.
    log.info('voice keypress arrived with no Check-in awaiting an answer', {
      journeyId: row.journeyId,
    });
    return twimlResponse(spokenReplyTwiml(voiceCheckInNoneDue()));
  }

  log.info('check-in confirmed by keypress', {
    journeyId: row.journeyId,
    checkInId: confirmed.id,
    seq: confirmed.seq,
  });

  return twimlResponse(spokenReplyTwiml(voiceCheckInThanks()));
}
