# Development tools

Tools that help while building and are switched off or deleted when the application is done. They never run in production.

## Inventory

| Tool | Purpose | Start | Where | Off switch |
|---|---|---|---|---|
| Mailpit | Catches all outgoing email: the Undelivered Alert to the operator, magic-link sign-in and bug reports | `bun run dev:tools` | inbox `http://127.0.0.1:8025`, SMTP `127.0.0.1:1025` (ports follow `MAILPIT_UI_PORT` and `SMTP_PORT`) | stop the `dev-tools` profile; set real SMTP settings |
| Dev console | In-app page: send texts as the Traveller or Monitor, read every text Waycheck "sent", see Journeys and jobs | `bun run dev` with `DEV_TOOLS_ENABLED=true` | `http://localhost:3000/dev` | `DEV_TOOLS_ENABLED=false`, or delete `src/dev/` and `app/dev/` |
| Simulator | Same as the console's send form, from the terminal | `bun run sim --from +14035550101 --body START` | terminal | delete `scripts/sim.ts` |
| Drizzle Studio | Browse and edit tables | `bun run db:studio` | `https://local.drizzle.studio` | do not run it |
| Test database | Throwaway Postgres on port 5433 for vitest | `kiri compose up -d db-test` | `127.0.0.1:5433` | needed by tests, keep |
| Tunnel | Public HTTPS URL to the local web server for Twilio webhooks | `kiri compose --profile tunnel up -d tunnel` | URL in `kiri compose logs tunnel` | stop it. Needed now that `POST /api/sms` and `POST /api/sms/status` exist, whenever a real Twilio number is pointed at this machine |

New scripts: `bun run dev:tools` runs `kiri compose --profile dev-tools up -d`. `bun run db:studio` runs `drizzle-kit studio`.

## Three layers of off switch

1. **Compose profile.** Tool containers sit behind the `dev-tools` and `tunnel` profiles. A plain `kiri compose up` never starts them.
2. **Environment flag.** `DEV_TOOLS_ENABLED` defaults to `false`. `config.ts` throws at startup if `NODE_ENV=production` and the flag is `true`. In-app dev code checks the flag through one function, `assertDevTools()`.
3. **Code isolation.** All dev-only code lives in `src/dev/`, `app/dev/` and `app/api/dev/`. Nothing else imports from `src/dev`. An eslint `import/no-restricted-paths` zone enforces that. (`no-restricted-imports` is already configured for the same files to ban `twilio` and `pg-boss`, and flat config replaces a rule's options rather than merging them, so a second block naming it would silently drop those bans.) Retiring the tools means deleting those folders and the compose profiles, with no other edit.

## Dev console

Route `/dev`, built in the last step of the slice. Dev route handlers return 404 unless `assertDevTools()` passes. It passes only when all three hold: `DEV_TOOLS_ENABLED=true`, `NODE_ENV` is not `production`, and the request host is `localhost` or `127.0.0.1`. The host check is a second line of defence, not a substitute for the flag.

| Tab | Shows |
|---|---|
| Simulate | pick a person (Traveller or Monitor), type a message, send. Calls `handleInbound` with a synthetic provider SID, the same path as `bun run sim` |
| Messages | newest `message_log` rows, both directions, status, attempts, error |
| Journeys | each Journey with state, step, Check-ins and their states |
| Jobs | pg-boss queue contents: queue, state, start time, retry count |

The console is read-only apart from Simulate. It never edits state by hand, so it cannot hide a bug in the transition rules.

## Email in development

Waycheck sends email already: the `message.confirm` job emails the Undelivered Alert to the operator when every channel for every person on the ladder has failed. The addresses for sign-in and bug reports arrive with the console and Better Auth issues.

```
SMTP_HOST=127.0.0.1
SMTP_PORT=1025   # also the host port Mailpit publishes; MAILPIT_UI_PORT=8025 is its inbox
SMTP_SECURE=false
MAIL_FROM=waycheck@localhost
```

Application code sends through a small `Mailer` interface, never directly through a library:

```ts
interface Mailer {
  send(input: { to: string; subject: string; text: string; html?: string }): Promise<void>;
}
```

`createMailer` chooses the implementation: `SmtpMailer` when `SMTP_HOST` is set and `LogMailer` otherwise. `LogMailer` writes the whole message through the logger at `warn` rather than dropping it, so an Undelivered Alert is never lost to a missing setting. In development the SMTP implementation points at Mailpit. In production it points at Resend's SMTP endpoint through the same settings, with `SMTP_USER=resend` and the Resend API key as `SMTP_PASSWORD`, by `docs/adr/0009-resend-over-smtp-for-email.md`. Mailpit needs no credentials. Production SMTP credentials are secrets and come from the environment. `OPERATOR_EMAIL` names the one address that receives an Undelivered Alert until Better Auth gives an Admin an identity.

## Hygiene

- Every dev port binds to `127.0.0.1`. Never publish Mailpit, Drizzle Studio or the dev console on a network interface. Mailpit has no login.
- Mailpit stores real-looking messages. Use fictional addresses and numbers only.
- The tunnel exposes the local app publicly. Run it only while testing a webhook, and stop it after.
- Dev passwords in `docker-compose.yml` are throwaway. Production secrets never appear in the repository.

## Retiring the tools

When the application is done:

1. Set `DEV_TOOLS_ENABLED=false` in every deployed environment. Confirm `/dev` returns 404.
2. Stop and remove the `dev-tools` and `tunnel` containers.
3. Delete `src/dev/`, `app/dev/`, `app/api/dev/`, `scripts/sim.ts` and the eslint exception.
4. Remove the `dev-tools` and `tunnel` services and profiles from `docker-compose.yml`, and the `dev:tools` and `sim` scripts.
5. Remove the `SMTP_*` development values from `.env.example` and point `Mailer` at the real provider.
6. Run `bun run typecheck`, `bun run lint` and `bun run test`. All must pass with no reference left to `src/dev`.

## Later tools (not in the slice)

Added by their own issues, behind the same profile and flag: a mock Google Maps and weather server for offline Route and Risk Score tests, a stub dead-man endpoint for the Watchdog, Playwright for console end-to-end tests, and Twilio test credentials once an account exists.
