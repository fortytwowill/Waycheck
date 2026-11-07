import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import { recordDeliveryReceipt } from '@/server/db/repo/message-log';
import { mapCallStatus, mapProviderStatus, type DeliveryStatus } from '@/server/domain/delivery';
import { isValidTwilioSignature } from '@/server/gateway/twilio-signature';
import { createLogger } from '@/server/log';

/**
 * Twilio's delivery receipts. `SPEC.md` Reliability 1: an alert counts as
 * delivered only on a "delivered" receipt, so this is what makes the difference
 * between "we sent it" and "it arrived".
 *
 * Signed like the inbound webhook, and for the same reason: a forged
 * `delivered` receipt for a Monitor alert that never arrived would make the
 * record claim someone was told when nobody was.
 */

export const dynamic = 'force-dynamic';

/**
 * Twilio posts a message receipt and a call receipt to the same URL with
 * different field names, so this accepts either shape and the handler decides
 * which mapping applies.
 */
const receiptSchema = z.union([
  z.object({
    MessageSid: z.string().min(1),
    MessageStatus: z.string().min(1),
    /** Present only on a failure. Twilio's numeric code, as a string. */
    ErrorCode: z.string().optional(),
  }),
  z.object({
    CallSid: z.string().min(1),
    CallStatus: z.string().min(1),
    ErrorCode: z.string().optional(),
  }),
]);

interface Receipt {
  readonly providerSid: string;
  readonly rawStatus: string;
  readonly status: DeliveryStatus | undefined;
  readonly channel: 'sms' | 'voice';
  readonly errorCode: string | undefined;
}

/** Reads whichever receipt arrived, and maps it with the right table. */
function readReceipt(params: Readonly<Record<string, string>>): Receipt | undefined {
  const parsed = receiptSchema.safeParse(params);
  if (!parsed.success) {
    return undefined;
  }

  if ('CallSid' in parsed.data) {
    return {
      providerSid: parsed.data.CallSid,
      rawStatus: parsed.data.CallStatus,
      status: mapCallStatus(parsed.data.CallStatus),
      channel: 'voice',
      errorCode: parsed.data.ErrorCode,
    };
  }

  return {
    providerSid: parsed.data.MessageSid,
    rawStatus: parsed.data.MessageStatus,
    status: mapProviderStatus(parsed.data.MessageStatus),
    channel: 'sms',
    errorCode: parsed.data.ErrorCode,
  };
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

export async function POST(request: Request): Promise<Response> {
  const config = getConfig();

  if (config.smsProvider !== 'twilio' || !config.twilioAuthToken) {
    return new Response(null, { status: 404 });
  }

  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );
  const params = formToRecord(await request.formData());

  const valid = isValidTwilioSignature({
    authToken: config.twilioAuthToken,
    signature: request.headers.get('x-twilio-signature'),
    url: new URL('/api/sms/status', config.publicBaseUrl ?? request.url).toString(),
    params,
  });

  if (!valid) {
    log.warn('delivery receipt rejected: the Twilio signature did not verify');
    return new Response(null, { status: 403 });
  }

  const receipt = readReceipt(params);

  if (!receipt) {
    log.error('delivery receipt rejected: a signed request was missing fields', {
      fields: Object.keys(params).sort().join(','),
    });
    return new Response(null, { status: 400 });
  }

  const { status } = receipt;

  if (!status) {
    // Invariant 1: an unrecognised status is never guessed at. Guessing
    // `delivered` is the dangerous direction, so the row is left alone and the
    // value is logged for whoever adds it.
    log.warn('delivery receipt ignored: an unrecognised provider status', {
      providerSid: receipt.providerSid,
      providerStatus: receipt.rawStatus,
      channel: receipt.channel,
    });
    return new Response(null, { status: 204 });
  }

  const { db } = getDb(config.databaseUrl);
  const row = await recordDeliveryReceipt(
    db,
    receipt.providerSid,
    status,
    receipt.errorCode ? `Twilio error ${receipt.errorCode}` : null,
    systemClock.now(),
  );

  if (!row) {
    // Either the SID is unknown, or the row is already terminal and a late or
    // replayed receipt must not move it.
    log.info('delivery receipt applied to no row', {
      providerSid: receipt.providerSid,
      providerStatus: receipt.rawStatus,
    });
    return new Response(null, { status: 204 });
  }

  const level = status === 'delivered' || status === 'sent' ? 'info' : 'warn';
  log[level]('delivery receipt recorded', {
    messageId: row.id,
    purpose: row.purpose,
    providerSid: receipt.providerSid,
    channel: receipt.channel,
    status,
  });

  return new Response(null, { status: 204 });
}
