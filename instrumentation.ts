/**
 * Next.js runs `register` once, before the first request: the `web` process's
 * equivalent of the worker's boot.
 *
 * Safety invariant 7: the environment is validated at startup. Invariant 9: a
 * production process with development tools enabled refuses to start, rather
 * than serving requests until something happens to read the config. The refusal
 * itself lives in `loadConfig`; this file is only what makes it happen early.
 */
export async function register(): Promise<void> {
  // The edge runtime has no server environment to validate, and importing the
  // config there would pull the database client into a bundle that cannot use it.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { getConfig } = await import('./src/server/config');
  getConfig();
}
