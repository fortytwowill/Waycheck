import type { Deps } from '../deps';
import type { HandlerRegistry } from './boss';
import { runArrivalAlert } from './handlers/arrival-alert';
import { runArrivalPrompt } from './handlers/arrival-prompt';
import { runCheckInPrompt } from './handlers/checkin-prompt';
import { runCheckInVoiceWindow } from './handlers/checkin-voice-window';
import { runCheckInWindow } from './handlers/checkin-window';
import { runDeclarationExpire } from './handlers/declaration-expire';
import { runMessageConfirm } from './handlers/message-confirm';
import { runMessageSend } from './handlers/message-send';
import { runMessageSweep } from './handlers/message-sweep';
import { runReadyExpire } from './handlers/ready-expire';

/**
 * Every queue's handler, bound to one set of `Deps`.
 *
 * `HandlerRegistry` is a total record over `QueueName`, so a queue declared in
 * `queues.ts` with no handler here fails `pnpm typecheck` rather than waiting
 * silently in the database for a worker that never listens to it.
 */
export function createRegistry(deps: Deps): HandlerRegistry {
  return {
    'message.send': (payload) => runMessageSend(deps, payload),
    'message.sweep': () => runMessageSweep(deps),
    'message.confirm': (payload) => runMessageConfirm(deps, payload),
    'declaration.expire': (payload) => runDeclarationExpire(deps, payload),
    'ready.expire': (payload) => runReadyExpire(deps, payload),
    'checkin.prompt': (payload) => runCheckInPrompt(deps, payload),
    'checkin.window': (payload) => runCheckInWindow(deps, payload),
    'checkin.voice.window': (payload) => runCheckInVoiceWindow(deps, payload),
    'arrival.prompt': (payload) => runArrivalPrompt(deps, payload),
    'arrival.alert': (payload) => runArrivalAlert(deps, payload),
  };
}
