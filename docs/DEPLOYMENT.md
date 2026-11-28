# Deployment

Waycheck has never been deployed and is not yet safe for real travellers
(`CLAUDE.md`). This is how the production stack is built and run when it is.
One image runs `web`, `worker` and `watchdog` on Bun; Postgres runs beside them.
Everything is driven by Kiri (`kiri compose …`), never Docker Desktop, Colima or
OrbStack. Why Bun, and why the image carries its own time zone files:
`docs/adr/0012-bun-runtime-and-package-manager.md`.

Files: `Dockerfile`, `.dockerignore`, `docker-compose.prod.yml`. Every command
below runs from the repository root with this prefix:

```bash
P="kiri compose --env-file .env.production -f docker-compose.prod.yml"
```

## `.env.production`

Never committed (`.gitignore` covers `.env*`, `.dockerignore` keeps it out of the
image). Compose reads it for the variables in `docker-compose.prod.yml`, and every
app container gets it through `env_file`.

| Key | Value |
|---|---|
| `WAYCHECK_TAG` | image tag to build or run, for example the commit hash |
| `POSTGRES_PASSWORD` | database password; `DATABASE_URL` is built from it |
| `BETTER_AUTH_SECRET` | at least 32 characters (`openssl rand -hex 32`) |
| `WAYCHECK_CREDENTIALS_KEY` | at least 16 characters. Changing it makes every stored Company credential unreadable |
| `OPERATOR_EMAIL` | where Undelivered Alerts go |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` | Resend: `smtp.resend.com`, `465`, `true`, `resend`, the API key (ADR 0009) |
| `MAIL_FROM` | sender address on a domain verified in Resend |
| `PUBLIC_BASE_URL` | the HTTPS address users reach |
| `BUG_REPORT_PROXY_SECRET` | at least 32 random characters; generate with `openssl rand -hex 32`, shared with the HTTPS proxy |
| `DEADMAN_URL` | external dead-man ping; the Watchdog warns when unset |
| `SENTRY_DSN` | optional: the DSN of your own Sentry project. Errors from `web`, `worker` and `watchdog` are reported there; unset sends nothing |
| `SMS_PROVIDER` | `fake` until Twilio is wired and reviewed |

`NODE_ENV=production` and `DEV_TOOLS_ENABLED=false` are set in the compose file
and cannot be overridden by the env file. The web service publishes port 3000 on
`127.0.0.1` only (`WEB_PORT` changes host port); whatever terminates HTTPS on
the host forwards to it. Generate `BUG_REPORT_PROXY_SECRET` with
`openssl rand -hex 32` and configure that same value in the web environment
and the HTTPS proxy's secret store. For every bug-report request, the proxy
must overwrite `X-Real-IP` with the connecting client's address and overwrite
`X-Waycheck-Proxy-Secret` with the shared secret; never pass either
client-supplied header through. Production rejects missing or incorrect proxy
secrets and refuses to start without the configured secret. Local development
without that secret stores the IP as `unknown` rather than trusting the
client-supplied address. Next.js does not expose the network peer address in a
Route Handler, so it cannot safely derive the IP itself.

## Build

```bash
$P --profile migrate build
```

Builds two images: `waycheck:$WAYCHECK_TAG` (web, worker, watchdog) and
`waycheck-migrate:$WAYCHECK_TAG` (the build stage, which still holds drizzle-kit
and the migrations). The build fails on purpose if the image's time zone files
stop loading (see "Time zone files" below).

A checkout on an ExFAT volume cannot be built while macOS has left `._*`
companion files in it: the build stops at once with `failed to xattr …/._<name>:
operation not permitted`, because the build engine reads every file's attributes
before `.dockerignore` applies. Run `dot_clean -m .` in the checkout first, or
build from a checkout on an APFS disk.

## Backup before every migration

```bash
$P exec -T db pg_dump -U waycheck -Fc waycheck > waycheck-$(date +%Y%m%d-%H%M%S).dump
```

Restore, only on purpose and only into a stopped app:

```bash
$P stop web worker watchdog
$P exec -T db pg_restore -U waycheck -d waycheck --clean --if-exists < waycheck-<date>.dump
```

## Migrate

Migrations never run on `up`. They run as an explicit one-shot:

```bash
$P up -d db
$P --profile migrate run --rm migrate
```

Never run `scripts/seed.ts` in production: it writes test people.

## Start and health

```bash
$P up -d web worker watchdog
$P ps                                   # web healthy; worker and watchdog running
curl http://127.0.0.1:3000/api/health   # {"status":"ok","database":"up",…}
```

`worker` and `watchdog` have no container health check: neither serves HTTP,
`restart: unless-stopped` covers a crash, and the Watchdog is itself the
product's liveness check. `worker` gets 40 s to stop because pg-boss waits up to
30 s for running jobs.

## Update

```bash
# set WAYCHECK_TAG to the new tag in .env.production
$P --profile migrate build
$P exec -T db pg_dump -U waycheck -Fc waycheck > waycheck-$(date +%Y%m%d-%H%M%S).dump
$P --profile migrate run --rm migrate
$P up -d web worker watchdog
```

## Rollback

Set `WAYCHECK_TAG` back to the previous tag, then:

```bash
$P up -d --no-build web worker watchdog
```

The schema is never rolled back automatically. Drizzle migrations only move
forward; an older image runs against a newer schema only if the migrations in
between were additive. Otherwise restore the dump taken before the migration.

Rolling the source back from Bun to Node and pnpm before the change is committed:
the two `git show`/`rm` loops in the plan that introduced Bun restore every file
from the `pre-bun-migration` tag; after a commit, `git revert` it.

## Time zone files

Bun 1.4.4's built-in time zone data predates tzdata 2026e and reads
`America/Edmonton` an hour off for dates after October 2026. The `Dockerfile`
therefore downloads ICU's 2026f time zone files, pinned by commit and SHA-256,
and points `ICU_TIMEZONE_FILES_DIR` at them. The last build step fails unless
Edmonton reads 06:00 at 2027-01-15T12:00Z.

To update them: change `ICU_TZ_VERSION`, the commit in `ICU_TZ_BASE` and the four
`--checksum` values, rebuild, then clear the time zone baseline once:

```bash
$P exec -T db psql -U waycheck -d waycheck -c 'delete from tz_baseline;'
```

Warning: `src/server/tz-guard.ts` makes every process refuse to start when its
offsets differ from the recorded baseline. Clearing it accepts the new data, so
do it only after a deliberate data change, with all three services stopped, and
re-check upcoming Check-in times afterwards (`docs/TESTING.md`). When a Bun
release passes the Edmonton check without the files, delete the block.

## Known issue: session cookie over HTTPS

With an `https://` `PUBLIC_BASE_URL`, Better Auth names the session cookie
`__Secure-better-auth.session_token`. `sessionTokenFromCookieHeader` in
`src/server/console/access.ts` reads only `better-auth.session_token`, so every
Console gate answers "no session" behind HTTPS. Fix it before the first HTTPS
deployment.
