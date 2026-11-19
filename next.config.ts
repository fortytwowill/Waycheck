import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The server bundle talks to Postgres through the `postgres` driver, which is
  // a native-ish socket client and must never be traced into the edge runtime.
  // The Sentry SDK must likewise be loaded from node_modules, never bundled:
  // its @sentry/server-runtime-injection dependency patches module loading,
  // which only works unpackaged.
  serverExternalPackages: ['postgres', '@sentry/node'],
  // The Console is reached over Tailscale during development; without this the
  // dev HMR websocket blocks the cross-origin request from that origin.
  allowedDevOrigins: ['100.96.105.10'],
  typescript: {
    // `bun run typecheck` is the gate. Letting the build also fail on type errors
    // keeps a broken type from reaching a deploy if typecheck is skipped.
    ignoreBuildErrors: false,
  },
};

export default nextConfig;
