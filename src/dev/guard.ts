import { getConfig, type Config } from '@/server/config';
import { createLogger, type Logger } from '@/server/log';
import { systemClock } from '@/server/clock';

/**
 * Safety invariant 9: development tools never reach production. Every dev page
 * and dev route passes through this module, so there is one place to read when
 * asking whether the tools can be reached.
 *
 * docs/DEVTOOLS.md names three layers of off switch. This is the second and the
 * third: the environment flag plus a host check as a second line of defence.
 * The first layer is the compose profile, and the startup refusal of
 * NODE_ENV=production with the flag on lives in src/server/config.ts, because a
 * misconfigured process must fail before it serves anything at all.
 */

export class DevToolsDisabledError extends Error {
  override readonly name = 'DevToolsDisabledError';
}

/** Hosts that cannot be reached from another machine. */
const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Strips the port from a Host header value. An IPv6 literal is bracketed
 * (`[::1]:3000`); an unbracketed value with several colons is a bare IPv6
 * address, which a Host header never carries but a direct caller might.
 */
function hostname(host: string): string {
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    return close > 0 ? host.slice(1, close) : '';
  }
  const parts = host.split(':');
  return parts.length > 2 ? host : (parts[0] ?? '');
}

export function isLocalHost(host: string | null | undefined): boolean {
  if (!host) {
    return false;
  }
  return LOCAL_HOSTNAMES.has(hostname(host).toLowerCase());
}

/**
 * Throws unless all three conditions in docs/DEVTOOLS.md hold: the flag is on,
 * the environment is not production, and the request came from this machine.
 *
 * The config is a parameter with the process config as its default, so a test
 * can ask the question about an environment without changing the process.
 */
export function assertDevTools(
  host: string | null | undefined,
  config: Config = getConfig(),
): void {
  if (!config.devToolsEnabled) {
    throw new DevToolsDisabledError('DEV_TOOLS_ENABLED is not true.');
  }
  // Unreachable through loadConfig, which refuses this combination at startup.
  // Kept because an unreachable guard costs one comparison and a removed one
  // costs a production console.
  if (config.nodeEnv === 'production') {
    throw new DevToolsDisabledError('Development tools are never served in production.');
  }
  if (!isLocalHost(host)) {
    throw new DevToolsDisabledError(`Development tools are local only; host was ${host ?? 'absent'}.`);
  }
}

/** A logger for the dev surfaces. Dev code builds its own so nothing else does. */
export function devLogger(): Logger {
  return createLogger({ level: getConfig().logLevel, now: () => systemClock.now() }).child({
    surface: 'dev-tools',
  });
}

/**
 * The host a route handler was reached on. Next.js builds `request.url` from the
 * incoming request, so its host is the Host header the client sent.
 *
 * shortcut: Host is client-controlled and does NOT prove the request came from
 * this machine. It is kept as a second-line defence only; bind `next dev` to
 * loopback or require a DEV_TOOLS_TOKEN for real locality. Upgrade when a
 * shared dev instance runs with real Traveller data.
 */
export function requestHost(request: Request): string {
  return request.headers.get('host') ?? new URL(request.url).host;
}

/**
 * 404 when a dev route may not answer, `undefined` when it may. 404 and not 403:
 * a switched-off tool should look absent rather than hidden.
 *
 * Invariant 1: the refusal is logged, so a developer wondering why `/dev` is a
 * 404 finds the reason instead of silence.
 */
export function devRouteDenial(request: Request): Response | undefined {
  try {
    assertDevTools(requestHost(request));
    return undefined;
  } catch (error: unknown) {
    devLogger().warn('dev route refused', {
      path: new URL(request.url).pathname,
      reason: error instanceof Error ? error.message : String(error),
    });
    return new Response(null, { status: 404 });
  }
}
