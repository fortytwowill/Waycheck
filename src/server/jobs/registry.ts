import type { Deps } from '../deps';
import { withSpan } from '../tracing';
import type { FetchLike } from '../sources/http';
import type { HandlerRegistry } from './boss';
import { runApprovalTimeout } from './handlers/approval-timeout';
import { runArrivalAlert } from './handlers/arrival-alert';
import { runArrivalPrompt } from './handlers/arrival-prompt';
import { runCheckInPrompt } from './handlers/checkin-prompt';
import { runCheckInVoiceWindow } from './handlers/checkin-voice-window';
import { runCheckInWindow } from './handlers/checkin-window';
import { runDeclarationExpire } from './handlers/declaration-expire';
import { runMessageConfirm } from './handlers/message-confirm';
import { runMessageSend } from './handlers/message-send';
import { runMessageSweep } from './handlers/message-sweep';
import { runMessagingCheck } from './handlers/messaging-check';
import { runReadyExpire } from './handlers/ready-expire';
import { runRoutesOffer } from './handlers/routes-offer';
import { runSourceCheck } from './handlers/source-check';

/**
 * Every queue's handler, bound to one set of `Deps`.
 *
 * `HandlerRegistry` is a total record over `QueueName`, so a queue declared in
 * `queues.ts` with no handler here fails `bun run typecheck` rather than waiting
 * silently in the database for a worker that never listens to it.
 */
export function createRegistry(deps: Deps, fetchImpl: FetchLike = fetch): HandlerRegistry {
  // One span per job run: when tracing is on, a slow or failing handler shows
  // up as exactly the queue that owns it.
  return {
    'message.send': (payload) => withSpan('job message.send', () => runMessageSend(deps, payload)),
    'message.sweep': () => withSpan('job message.sweep', () => runMessageSweep(deps)),
    'message.confirm': (payload) =>
      withSpan('job message.confirm', () => runMessageConfirm(deps, payload)),
    'declaration.expire': (payload) =>
      withSpan('job declaration.expire', () => runDeclarationExpire(deps, payload)),
    'ready.expire': (payload) => withSpan('job ready.expire', () => runReadyExpire(deps, payload)),
    'checkin.prompt': (payload) =>
      withSpan('job checkin.prompt', () => runCheckInPrompt(deps, payload)),
    'checkin.window': (payload) =>
      withSpan('job checkin.window', () => runCheckInWindow(deps, payload)),
    'checkin.voice.window': (payload) =>
      withSpan('job checkin.voice.window', () => runCheckInVoiceWindow(deps, payload)),
    'arrival.prompt': (payload) =>
      withSpan('job arrival.prompt', () => runArrivalPrompt(deps, payload)),
    'arrival.alert': (payload) =>
      withSpan('job arrival.alert', () => runArrivalAlert(deps, payload)),
    'approval.timeout': (payload) =>
      withSpan('job approval.timeout', () => runApprovalTimeout(deps, payload)),
    'sources.check': (payload) =>
      withSpan('job sources.check', () => runSourceCheck(deps, payload, fetchImpl)),
    'routes.offer': (payload) =>
      withSpan('job routes.offer', () => runRoutesOffer(deps, payload, fetchImpl)),
    'messaging.check': (payload) =>
      withSpan('job messaging.check', () => runMessagingCheck(deps, payload)),
  };
}
