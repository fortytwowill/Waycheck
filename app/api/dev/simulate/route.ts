import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { devDeps } from '@/dev/deps';
import { devLogger, devRouteDenial, requestHost } from '@/dev/guard';
import { findSimulationTarget } from '@/dev/queries';
import { handleInbound } from '@/server/inbound/handle-inbound';

/**
 * The Simulate tab's submit target: sends a text as a chosen Traveller or
 * Monitor. It calls `handleInbound` with a synthetic provider SID, which is the
 * same path a real inbound text takes (docs/DEVTOOLS.md), so the console cannot
 * produce a state the SMS path could not.
 *
 * 404 unless assertDevTools() passes.
 */

export const dynamic = 'force-dynamic';

/**
 * A concatenated SMS tops out at 1600 characters. A longer body could never
 * arrive from a phone, so the console refuses it rather than testing a case the
 * product cannot meet.
 */
const MAX_BODY_CHARS = 1600;

const formSchema = z.object({
  personId: z.uuid({ error: 'pick a person' }),
  body: z.string().trim().min(1, { error: 'type a message' }).max(MAX_BODY_CHARS),
});

/** Marks the text as the console's, so a log line says where it came from. */
function syntheticSid(): string {
  return `dev-console-${randomUUID()}`;
}

export async function POST(request: Request): Promise<Response> {
  const denial = devRouteDenial(request);
  if (denial) return denial;
  // Block cross-site form submissions: a malicious page the developer visits
  // could otherwise POST here with a spoofed Host. Same-origin requests from
  // the dev console itself always send one of these headers.
  // The Origin must name the host this request arrived on, so a page served by
  // any other server — another local app on a different port included — cannot
  // drive the simulator either.
  const origin = request.headers.get('origin');
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (origin !== null) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (originHost === null || originHost !== requestHost(request)) {
      return Response.json({ error: 'cross-origin simulate requests are refused' }, { status: 403 });
    }
  }
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return Response.json({ error: 'simulate accepts only same-origin requests' }, { status: 403 });
  }

  const form = await request.formData();
  const parsed = formSchema.safeParse({
    personId: form.get('personId'),
    body: form.get('body'),
  });
  if (!parsed.success) {
    return Response.json({ error: z.prettifyError(parsed.error) }, { status: 400 });
  }

  const deps = await devDeps();
  const target = await findSimulationTarget(deps.db, parsed.data.personId);
  if (!target) {
    return Response.json({ error: 'that person is not enrolled' }, { status: 400 });
  }

  const log = devLogger();
  try {
    const result = await handleInbound(deps, {
      to: target.to,
      from: target.from,
      body: parsed.data.body,
      providerSid: syntheticSid(),
    });
    // 303 so the browser follows with a GET and a reload does not resend.
    return Response.redirect(
      new URL(`/dev?tab=messages&result=${result.reason ?? 'handled'}`, request.url),
      303,
    );
  } catch (error: unknown) {
    // Invariant 1: no silent failure. The console shows the error and the log
    // keeps it, rather than redirecting as though the text had been accepted.
    log.error('simulated inbound text failed', { error });
    return Response.json(
      { error: error instanceof Error ? error.message : 'the simulated text failed' },
      { status: 500 },
    );
  }
}
