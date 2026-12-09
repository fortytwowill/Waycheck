# Waycheck spec (v1)

Terms are defined in `GLOSSARY.md`. Decisions with lasting cost are in `docs/adr/`. The first build is the thin slice in `docs/BUILD-PLAN.md`; agent rules are in `CLAUDE.md`.

**Not yet built** — the following SPEC items are planned, not shipped; see `docs/BUILD-PLAN-CONSOLE.md` for the order: STOP (§ Journey lifecycle 1), STATUS (§ Reliability 6), the company-editable Check-in Frequency table with risk tightening (§ 7), and CSV report output (§ Reports; the Excel workbook is the part that shipped).

## Scope

Open-source (MIT), multi-Company SaaS. Travellers use SMS and voice only. Admin, Monitor and Approver use a mobile-friendly web console. English only.

## Journey lifecycle

1. **Enrol.** Admin adds a Traveller by name and mobile number. First text asks for YES. STOP ends all texts and notifies the Monitor and Admin.
2. **Declare** by SMS, in this order: starting point, destination, departure time, Route, hours slept, physical condition (1 to 3), mental condition (1 to 3), Declared Weather (1 to 7, a few words after 7), road conditions (1 to 6, a few words after 6), driving in the dark (yes, no, unsure), phone coverage (yes, no, unsure), hands-free device (yes, no). The weather, road and dark questions ask the Traveller to check the forecast, 511 or DriveBC, and sunrise and sunset first. Hands-free "no" blocks the Journey. One declared, approved or underway Journey per Traveller.
3. **Route choice.** Google Maps returns up to three numbered driving Routes with Estimated Duration (driving time plus Break Allowance, default 10 minutes per driving hour). Each shows Road Conditions. The Traveller replies with one number. The expected arrival is the departure plus the chosen Route's Estimated Duration; the Traveller does not type an arrival time (`docs/adr/0014-the-route-sets-the-expected-arrival.md`).
4. **Checks.** The Daylight Window comes from a sunrise and sunset API for the start and destination and is shown to the Traveller. Risk Score is computed. Approval is required if any of these hold: Risk Score above threshold, any part outside the Daylight Window, phone coverage not full.
5. **Approval.** Approver gets an SMS and a web card, replies YES or NO. No answer within the timeout moves to the next Fallback, then auto-denies. The Traveller is told and may resubmit.
6. **Start.** Traveller texts START. Refused if projected arrival falls outside the Daylight Window without Approval, or if the Company's messaging health check is failing. The confirmation lists the Check-in times and the Monitor's number. No START within the Company-set time after planned departure expires the Journey, with no Monitor alert.
7. **Check-ins** run at the Check-in Frequency from the default table, one step tighter above the Risk Score threshold. Company can edit the table.
8. **Arrival.** At expected arrival the system asks "Have you arrived?". YES closes the Journey. NO, or no reply after T3, alerts the Monitor to call. The Monitor may close the Journey or set an Arrival Extension, each with a mandatory written reason. An Extension past sunset needs Approval.

A multi-day trip is one new Journey per day.

## Escalation ladders

Check-in: text "Reply OK" at due time. If that text is known to be undelivered, skip to the Voice Confirmation. No reply within T1: Voice Confirmation, answered by keypress. No keypress within T2: alert the Monitor, who calls. The Check-in stays flagged until the Traveller confirms or the Monitor closes it with a description of the call.

Acknowledgement: a Monitor or Approver alert not acknowledged within the Company-set time moves to the next Fallback.

Incident: the Traveller texts INCIDENT and picks a type (breakdown, road closure, accident, weather change, other). Check-in and arrival ladders pause. The Monitor calls and resolves with a mandatory note. The Journey then resumes or closes.

Replies are parsed leniently ("ok", "OK.", "okay", thumbs-up). Unclear replies get one re-prompt, then count as no reply. Sender identity is the enrolled number only. Spoofing is an accepted v1 risk, with a PIN later.

## Risk Score

The score is the sum of one weight per answer the Traveller texted. Sleep: under 6 hours 1, under 4 hours 2. Physical and mental condition: 0, 1 or 2 for the answers 1, 2 or 3. Weather along the route: clear 0; rain, wind or other 1; snow, fog or smoke 2; ice 3. Roads: dry 0; wet or other 1; snow, slush, closure or construction 2; icy 3. Driving in the dark: no 0, yes or unsure 1. Phone coverage: yes 0, unsure 1, no 2. A Journey over 4 hours 1. The highest score is 16. Default threshold 5: green 0 to 3, yellow 4 to 5, red above. Weights and threshold are editable.

Only the Traveller's answers score. Weather, Road Conditions, daylight and driving time from the outside sources are fetched once, when a declaration completes, and stored for audit; they never add points. A source that fails is recorded as failed, not scored. A Monitor or Approver compares the two in the Traveller's risk evaluation, opened from an icon beside the Traveller's name on the Live Board.

## Company configuration (web)

Everything below is per Company and editable in the console:
- Service credentials, stored encrypted and never shown after saving: Twilio (Account SID, Auth Token, sending number or Messaging Service SID), Google Maps (one key, used for Routes and Geocoding), the weather source, and the Road Conditions source for each region the Company drives (511 Alberta, DriveBC). A source needing no secret, such as an open data feed, is configured with its URL alone. Transactional email is not here: it is an operator credential by `docs/adr/0009-resend-over-smtp-for-email.md`.
- Monitor and Approver, each an ordered list with Fallbacks: the top person is the Monitor (or Approver) and everyone below is a Fallback.
- Risk weights and threshold, Check-in Frequency table, Break Allowance.
- T1, T2, T3, acknowledgement time, Approval timeout, start-expiry time.
- Data retention, default 12 months for declared answers.
- Reliability settings: delivery wait D, heartbeat and grace periods, messaging health-check interval, operator email. See Reliability.

## Reports

Any of Admin, Monitor and Approver runs a Report for their Company. A "Period" button opens the dialog described under UI. Content: Journeys, Check-ins, Flagged Check-ins with descriptions, Incidents, Approvals, Arrival Extensions, Undelivered Alerts and outage periods, with totals on top. Output on screen and CSV. Excel and PDF later. The sensitive declared answers are deleted after retention. The audit log keeps everything else, append-only.

## Roles and auth

Better Auth with the organization plugin. A Company is an organisation. Roles are Admin, Monitor and Approver, and one person may hold several. Login is by email magic link, with single sign-on later. Travellers have no web login and live as records with a mobile number. Multi-role is supported by Better Auth 1.7.15: a member's roles are stored comma-separated and set with a string or array.

## UI

- **Library and theme.** Mantine v9 under the Next.js App Router (confirmed in Mantine 9.0.0 docs). The root layout sets `mantineHtmlProps` on `<html>` and `ColorSchemeScript` in `<head>`. Reuse iCTRL's `src/theme.ts`: blue primary, Outfit and JetBrains Mono, medium radius, glass Card variant. That theme holds a function, so create `MantineProvider` inside a `'use client'` wrapper, since a server layout cannot pass functions to client components.
- **Theme toggle.** iCTRL's three-way control for light, auto and dark. Mantine stores the choice in the browser. Add `ColorSchemeScript` so the Next.js page doesn't flash.
- **Live Board.** A console page for Monitors, Approvers and Admins, described under Reliability.
- **Footer.** Every page ends with a centred, small, muted "Bug Report" link with a bug icon, copied from Grapplr's `bug-widget.tsx`. It opens a dialog with description, optional screenshot, current route and user agent. The API route is `POST /api/bug-reports`, rate-limited to 5 per 10 minutes, and notifies admins.
- **Period picker.** Copy iCTRL's `LogPeriodPicker`: a "Period: All dates" button, a "Choose period" dialog, start and end inputs with calendar, a banner showing the earliest and latest records, dates outside it disabled, loading and error states, and a narrow-screen layout.

## Stack

TypeScript, Next.js, Postgres with durable scheduled jobs for every timer, at least two worker replicas, a separate Watchdog process, Better Auth, Mantine v9, Twilio, Docker Compose. Puter.js was rejected.

## Reliability: no silent failure

The product promise is that someone is watching. Each safeguard below exists so that a failure becomes visible, never silent.

1. **Delivery tracking.** Every outbound text and call has a Twilio status callback. An alert counts as delivered only on a "delivered" receipt. No receipt within the delivery wait D, or an "undelivered" or "failed" status, makes it unconfirmed.
2. **Retry and channel switch.** An unconfirmed Monitor or Approver alert is retried once by SMS, then placed as a voice call, then sent to the next Fallback. If every person and channel fails, the alert becomes an **Undelivered Alert**: emailed to all Admins and the platform operator, and shown in red on the Live Board. An unconfirmed Check-in prompt skips straight to the Voice Confirmation. It is never treated as the Traveller's fault.
3. **Watchdog.** A separate small process, started apart from the job worker. It reads the database and checks three things on an interval the platform operator sets in Settings (15 to 300 seconds, default one minute): the worker heartbeat (written every 30 seconds) is fresh, no scheduled job is overdue by more than the grace period, and the database answers. It alerts through its own direct Twilio and email calls, never through the job queue it is watching. It also pings an external dead-man URL on every healthy cycle, so an outside service raises the alarm if the whole host, including the Watchdog, goes down. Each check is recorded, so the Live Board can show when the next one is due.
4. **Degraded Mode.** When the Watchdog finds the system unhealthy, it texts every Traveller with a Journey underway: "Waycheck monitoring is interrupted. Your Monitor has been told. Call [Monitor number] if you need help." It also texts the Monitors and emails the Admins. A second text goes out when service recovers.
5. **Recovery after an outage.** On restart, overdue jobs run immediately, oldest first, and escalations resume at their next step rather than restarting. Monitor alerts for these say "delayed by an outage from [time] to [time]". At least two worker replicas run at once, and jobs are claimed so none runs twice.
6. **Traveller visibility.** The START confirmation lists the Check-in times and the Monitor's number. The Traveller can text STATUS at any time for the next Check-in time and whether monitoring is healthy.
7. **Live Board.** A mobile-friendly console page for Monitors, Approvers and Admins listing every Journey underway: the Traveller, the last Check-in, the next Check-in due, any flag, Incident or Undelivered Alert, and a health banner showing the age of the last heartbeat. It refreshes every 15 seconds. It also counts down to the Watchdog's next check, restarting at the interval set in Settings, and says in red when a check is late. If a refresh fails or data is more than 60 seconds old, it turns grey with "Data is stale, call your Travellers directly".
8. **Messaging health check.** Each Company's Twilio credentials and number are tested on a schedule, default hourly. Failure alerts the Admins by email and the console banner. While the check fails, START is refused with "Journeys cannot start while messaging is down", because a Journey nobody can be alerted about is not safe. Credentials are Company-supplied, so expiry and unpaid balances are expected failures.
9. **Fail closed on other services.** If Google Maps fails, a Journey cannot be declared. If a weather, Road Conditions, daylight or driving-time source fails, the failure is stored with the rest of the check and no points are added: outside sources never score.
10. **Duplicates.** Twilio retries inbound webhooks, so inbound messages are deduplicated by their message ID and all jobs are safe to run twice.

Configurable per Company: D, the heartbeat and grace periods, the health-check interval, operator email, and the external dead-man URL (platform-level). Reports include Undelivered Alerts and outage periods.

## Decisions to note

- Bug reports go to the platform operator, not to each Company's Admin.

## Open assumptions

- v1 ships SMS first and Voice Confirmation second. Safeguards 2 and 4 depend on voice, so voice moves into v1 for Monitor and Approver alerts, and Travellers' Voice Confirmation follows.
