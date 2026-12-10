# Frontend

## Scope in the slice

Almost nothing. The web process serves a placeholder home page that says "Waycheck", `GET /api/health`, the four signature-verified routes Twilio posts to (`POST /api/sms`, `POST /api/sms/status`, `POST /api/voice/script` and `POST /api/voice/checkin`) and, behind `DEV_TOOLS_ENABLED`, the dev console at `/dev` with its two routes under `/api/dev`. None of those has a human interface beyond the dev console. Travellers use SMS only. Everything below applies from the console child issue onward, but the scaffold must already follow it so nothing is redone.

## Stack

Next.js App Router, React and Mantine v9. Installed today: `@mantine/core`, `@mantine/hooks` and `@mantine/notifications`. The console child issue adds `@mantine/dates` and `@mantine/form` for its screens, `@tabler/icons-react` for icons, and `lucide-react` only for the bug icon in the footer; none of those four is a dependency yet. Mobile-first: Monitors use phones.

## Root layout

Mantine v9 documents this setup for the App Router, and `app/layout.tsx` already follows it: import the styles in the layout, set `mantineHtmlProps` on `<html>`, and put `ColorSchemeScript` in `<head>`. The shipped layout also imports `@mantine/notifications/styles.css`, loads the two fonts with `next/font/google`, and leaves `defaultColorScheme="auto"` on `MantineProvider` alone:

```tsx
// app/layout.tsx  (server component)
import '@mantine/core/styles.css';
import { ColorSchemeScript, mantineHtmlProps } from '@mantine/core';
import { Providers } from './providers';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-CA" {...mantineHtmlProps}>
      <head><ColorSchemeScript /></head>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
```

```tsx
// app/providers.tsx
'use client';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { theme } from '@/theme';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <Notifications />
      {children}
    </MantineProvider>
  );
}
```

`Providers` must be a client component. The theme contains a function (the Card `classNames` resolver), and a server layout cannot pass functions to a client component. Mantine's entry points already carry `'use client'`, so Mantine components need no extra directive.

## Theme

The iCTRL theme has already been copied into `src/theme.ts`, with its stylesheet at `src/components/ui/surfaces.module.css`:

- Primary colour `blue`, radius `md` on Button, Card, TextInput and Select.
- Fonts: Outfit for text and headings, JetBrains Mono for numbers that must align (phone numbers, times). The layout loads them with `next/font/google`.
- The glass Card variant and `BRAND_GRADIENT` stay as they are.

### Contrast and touch size

Mantine's defaults miss WCAG AA on the Console's backgrounds, so the theme corrects them once instead of per component:

- `primaryShade` is 8 in both schemes (white text on `blue-6` is 3.56:1, on `blue-8` 5.02:1).
- `cssVariablesResolver` in `src/theme.ts` (wired in `app/providers.tsx`) overrides `--mantine-color-dimmed`, `--mantine-color-red-text` and `--mantine-color-error`. Every `c="dimmed"`, `c="red"` and required asterisk inherits the fix. In components, never set a text colour with a literal hex. In dark mode dimmed (`dark-1`, 6.85:1) sits close to body text (`dark-0`, 9.37:1) because `dark-2` fails at 3.53:1; contrast wins over hierarchy there.
- `app/globals.css`: controls are at least 24px on a mouse and 44px under `pointer: coarse` (Monitors use phones), including menu entries, switch rows, the segmented control and checkbox labels. Text fields are 16px there, because iOS Safari zooms the page in when a focused field has smaller text. Pick a Mantine size; do not shrink a control with inline styles.

### Console shell

Signed-in pages start with `ConsoleHeader` (`src/components/console-header.tsx`): logo, one `h1`, then the page's `links` to the other Console pages, Sign out and the theme choice. From Mantine's `sm` breakpoint (768px) up those sit in a row beside the title. Below it they are behind one Menu button: the row is wider than a phone, and a page wider than the screen pushes every dialog off it. Both versions are in the markup and CSS shows one of them (`visibleFrom`, `hiddenFrom`), so the server and the browser render the same thing. The logo is `next/image`; Mantine's `Image` is `width: 100%` in CSS, which beats its width prop inside a flex row. Section headings are `h2`.

The Live Board's health icon (`src/components/board-status-icon.tsx`) comes from `boardStatus` in `src/server/domain/live-board.ts`: green check = fresh beat, no outage, last refresh good; yellow triangle = beat later than 60 s with no outage open yet, or never seen; red cross = an outage is open (Degraded Mode) or the last refresh failed. A stale board is red, not grey as `SPEC.md` Reliability 7 words it, because the Console shows only green, yellow and red.

### Phones (below 768px)

A table cannot fit a phone, so each row of a list is drawn as a block of label-and-value lines (`app/globals.css`, the `.waycheck-rows` rules). From 768px up the same markup is an ordinary table. Every Console list follows this:

- Put `className="waycheck-rows"` on the `Table.ScrollContainer`.
- Give each cell `data-label` with its column heading's text. A first cell without one is the block's heading; a cell that holds only buttons that name themselves gets none.
- A labelled cell has exactly one child (one run of text or one element): it is a two-column grid, label then value, and a second child would start a new line under the label.

A form whose controls sit in a row uses `Flex` with `direction={{ base: 'column', sm: 'row' }}` and `align={{ base: 'stretch', sm: 'flex-end' }}`, so the controls are full width on a phone. The sign-in and enrolment cards use `p={{ base: 'md', sm: 'xl' }}`.

The tables of the dev console under `app/dev/` stay tables: it answers only on this machine.

### Hydration

Two things can make React report "a tree hydrated but some attributes didn't match" on every load. The theme toggle used to: Mantine reads the saved scheme from localStorage during the first browser render, the server cannot, so anyone who picked light or dark mismatched. `ThemeToggle` now shows "System" until mounted. Second, a browser extension can inject its own `<script>` into `<head>` ahead of `ColorSchemeScript`; the `suppressHydrationWarning` on that element silences the warning for that one node.

## Theme toggle

Built: `src/components/theme-toggle.tsx`, a light / system / dark segmented control using `useMantineColorScheme`, placed by `ConsoleHeader` and on the sign-in page. Mantine persists the choice in the browser. `ColorSchemeScript` prevents a flash on load.

## Footer and bug report

Planned with the console; neither the footer nor `POST /api/bug-reports` is built. Every page, including sign-in, will end with the Bug Report footer, copied from Grapplr's `src/components/bug-widget/bug-widget.tsx`: a centred, small, muted button with a bug icon and the text "Bug Report" that opens a dialog. Restyle it with Mantine components (`Modal`, `Textarea`, `FileInput`, `Button`) instead of Grapplr's Tailwind classes.

- Dialog fields: description (required), optional screenshot, plus the current route and the user agent sent automatically.
- API: `POST /api/bug-reports`, JSON body validated with zod, rate-limited to 5 per 10 minutes per signed-in user or per IP, notifies the platform operator by email.
- Reports go to the platform operator, not to Company Admins.
- Show success and failure with a Mantine notification, as iCTRL's `BugReportDialog` does.

## Report period picker

Planned with the Reports issue; nothing of it exists yet. Reports will use a period picker copied from iCTRL's `src/components/common/LogPeriodPicker.tsx` and `src/lib/logPeriod.ts`. A button reads "Period: All dates" and opens a "Choose period" dialog with start and end date inputs, a calendar, a banner "Available records: {earliest} to {latest}", dates outside that range disabled, loading and error states with a Retry button, and a narrow-screen layout. Port its `logPeriodPicker.test.tsx` too.

## Screens (console child issue)

The console screens exist behind sign-in and the role gate: `/sign-in`,
`/console/live-board`, `/console/reports`, `/console/settings`,
`/console/travellers`, and the public enrolment form at `/enrol/[token]`. The
Live Board's data comes from `readLiveBoard` in
`src/server/db/repo/live-board.ts`, and the staleness and health rules in
`src/server/domain/live-board.ts` hold the 15-second refresh and the 60-second
staleness window. The table below is the role map; anything in it not built yet
is listed in `docs/BUILD-PLAN-CONSOLE.md`.

| Screen | Roles | Purpose |
|---|---|---|
| Sign-in | all | email magic link |
| Live Board | Admin, Monitor, Approver | Journeys underway, Risk Score (green 0–3, yellow 4–5, red 6–16) with a per-Traveller risk evaluation dialog, Watchdog countdown at the Settings interval, next Check-in, flags; data reloads every 15 s. The refresh button reloads the list and asks the Watchdog to check now, so the countdown restarts because a check happened; a Watchdog that does not answer in 10 s gets a yellow notice. The countdown and the age of the data come from the server's numbers and elapsed time, so a background tab does not freeze them; the board reloads when the tab is shown again, turns stale when a request fails or hangs, and shows "Signed out" with a sign-in link when the session ends. Every Console header has a Sign out button |
| Flagged Check-ins | Monitor | list; closing one requires a written description |
| Journey detail | Admin, Monitor, Approver | timeline of messages and states |
| Approvals | Approver | pending Journeys, Approve or Deny |
| Reports | Admin, Monitor, Approver | period picker, on-screen table, CSV download |
| Settings | Admin | Twilio credentials, Resend email, outside-service keys (Google Maps, road conditions), Monitor and Approver lists (top person is the Monitor/Approver; reorder and remove only, people join by invitation), Watchdog interval (platform operator only) |
| Travellers | Admin, Monitor, Approver | Admin: send an invitation as a Traveller, Monitor or Approver by number or email, review what people sent and approve or reject it, cancel or resend an invitation, edit or remove a Traveller. Monitor and Approver: a read-only list of name, phone and emergency contact (`/console/travellers`) |
| Enrol | anyone with the link | the invited person's own form: details and consent, plus an emergency contact for a Traveller or the role's duties and a required acceptance for a Monitor or Approver (`/enrol/[token]`, no sign-in) |

## Rules

- All UI strings will live in `src/strings.ts`, which the console child issue creates; there is no UI copy to hold yet. SMS copy already lives in `src/server/domain/messages.ts`. English only for now, Canadian spelling.
- Server components fetch data on the server. Client components call route handlers, never the database.
- Check roles on the server with Better Auth `hasPermission` before returning data. Hiding a button is not access control.
- Every Console API route runs `consoleGate` (`src/server/console/api.ts`). A request that is not GET, HEAD or OPTIONS must carry an `Origin` (or, failing that, a `Referer`) matching the Console's own origin or `PUBLIC_BASE_URL`; a missing, `null` or other origin gets 403 `cross_origin`. The session cookie is `SameSite=Lax`, which does not stop a page on a sibling origin of the same site. `readJson` also refuses a body that is not `application/json` with 415, so a cross-origin page cannot dodge the browser's preflight with `text/plain`. Client code must therefore send `Content-Type: application/json` and let the browser add `Origin`; `sendJson` already does.
- Forms use `@mantine/form` with the same zod schema as the route handler.
- Credentials are write-only in the UI: show "Saved" and a Replace button, never the value.
- Accessibility: every control has a label, the focus order follows the visual order, colour is never the only signal (flags also carry an icon and text).
- Test with the Mantine render helper pattern from iCTRL's `src/test/render.tsx`. There are no component tests yet, so that helper arrives with the first screen.
