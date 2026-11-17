# One image for web, worker and watchdog: src/server/tz-guard.ts refuses to
# start processes whose runtimes disagree about a time zone.
ARG BUN_VERSION=1.4.4
FROM oven/bun:${BUN_VERSION}-slim AS base
WORKDIR /app
# Bun's built-in time zone data predates tzdata 2026e and reads America/Edmonton
# an hour off; ICU loads these files instead.
# ponytail: files pinned by hand. Delete this block once a Bun release passes the
# Edmonton check at the end of this file without it. To update: change the
# version, commit and four checksums, rebuild, then follow docs/DEPLOYMENT.md.
ARG ICU_TZ_VERSION=2026f
ARG ICU_TZ_BASE=https://raw.githubusercontent.com/unicode-org/icu-data/6eac2f4d349d9f4a0825103bb41845d8e5ab7add/tzdata/icunew/${ICU_TZ_VERSION}/44/le
# ADD --chmod would also apply 644 to a directory it creates, and the bun user
# could not enter it: ICU would silently fall back to Bun's own data.
RUN install -d -m 755 /usr/local/share/icu-tz
ADD --chmod=644 --checksum=sha256:d9382726ee8a499514310e63a9e97f1dbdd7fc2db328e1a785dde05f2afbb7e6 ${ICU_TZ_BASE}/zoneinfo64.res /usr/local/share/icu-tz/
ADD --chmod=644 --checksum=sha256:cc9d283bb2797813a17c00d80c2a86d27bc80da5e1cd24da846e8b4af6dbd860 ${ICU_TZ_BASE}/metaZones.res /usr/local/share/icu-tz/
ADD --chmod=644 --checksum=sha256:5e77ce5afb7374a36cbe3be197d0a6deaa919e6f672c2a372f7a9d91b7f8534f ${ICU_TZ_BASE}/timezoneTypes.res /usr/local/share/icu-tz/
ADD --chmod=644 --checksum=sha256:377691d021bbdd7012806d8188412d13e587a76b64ecc7b79fec4dc36a419deb ${ICU_TZ_BASE}/windowsZones.res /usr/local/share/icu-tz/
ENV ICU_TIMEZONE_FILES_DIR=/usr/local/share/icu-tz

FROM base AS deps
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile

FROM base AS prod-deps
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production

FROM deps AS build
COPY . .
ENV NODE_ENV=production
RUN bun run build && rm -rf .next/cache

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps --chown=bun:bun /app/node_modules ./node_modules
COPY --from=build --chown=bun:bun /app/.next ./.next
COPY --chown=bun:bun package.json tsconfig.json next.config.ts ./
COPY --chown=bun:bun public ./public
COPY --chown=bun:bun src ./src
USER bun
# Fails the build if the files above stop loading: at 2027-01-15T12:00Z Edmonton
# is 06:00 with tzdata 2026e or later and 05:00 with the data inside Bun.
RUN bun -e 'const h = new Intl.DateTimeFormat("en-US", { timeZone: "America/Edmonton", hour12: false, hour: "2-digit" }).format(new Date("2027-01-15T12:00:00Z")); if (h !== "06") { console.error("ICU time zone files not loaded: Edmonton reads hour " + h); process.exit(1); }'
EXPOSE 3000
CMD ["bun", "--bun", "node_modules/next/dist/bin/next", "start"]
