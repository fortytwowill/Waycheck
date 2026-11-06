import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The server bundle talks to Postgres through the `postgres` driver, which is
  // a native-ish socket client and must never be traced into the edge runtime.
  serverExternalPackages: ['postgres'],
  typescript: {
    // `pnpm typecheck` is the gate. Letting the build also fail on type errors
    // keeps a broken type from reaching a deploy if typecheck is skipped.
    ignoreBuildErrors: false,
  },
};

export default nextConfig;
