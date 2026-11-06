# Frontend

## Scope in the slice

Almost nothing. The slice ships a placeholder home page that says "Waycheck" and `GET /api/health`. Travellers use SMS only. Everything below applies from the console child issue onward, but the scaffold must already follow it so nothing is redone.

## Stack

Next.js App Router, React, Mantine v9 (`@mantine/core`, `@mantine/hooks`, `@mantine/dates`, `@mantine/form`, `@mantine/notifications`), `@tabler/icons-react` for icons, `lucide-react` only for the bug icon in the footer. Mobile-first: Monitors use phones.

## Root layout

Mantine 9.0.0 documents this setup for the App Router. Import styles in the layout, set `mantineHtmlProps` on `<html>`, and put `ColorSchemeScript` in `<head>`:

```tsx
// app/layout.tsx  (server component)
import '@mantine/core/styles.css';
import { ColorSchemeScript, mantineHtmlProps } from '@mantine/core';
import { Providers } from './providers';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-CA" {...mantineHtmlProps}>
      <head><ColorSchemeScript defaultColorScheme="auto" /></head>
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

Copy the iCTRL theme from `/Volumes/External/WILL/iCTRL/src/theme.ts` into `src/theme.ts`, with its `surfaces.module.css`:

- Primary colour `blue`, radius `md` on Button, Card, TextInput and Select.
- Fonts: Outfit for text and headings, JetBrains Mono for numbers that must align (phone numbers, times). Load them with `next/font/google` in the layout.
- The glass Card variant and `BRAND_GRADIENT` stay as they are.

## Theme toggle

Copy `src/components/theme-toggle.tsx` from iCTRL: a `SegmentedControl` with light, auto and dark, using `useMantineColorScheme`. Mantine persists the choice in the browser. Place it in the console header. `ColorSchemeScript` prevents a flash on load.

## Footer and bug report

Every page, including sign-in, ends with the Bug Report footer, copied from Grapplr's `src/components/bug-widget/bug-widget.tsx`: a centred, small, muted button with a bug icon and the text "Bug Report" that opens a dialog. Restyle it with Mantine components (`Modal`, `Textarea`, `FileInput`, `Button`) instead of Grapplr's Tailwind classes.

- Dialog fields: description (required), optional screenshot, plus the current route and the user agent sent automatically.
- API: `POST /api/bug-reports`, JSON body validated with zod, rate-limited to 5 per 10 minutes per signed-in user or per IP, notifies the platform operator by email.
- Reports go to the platform operator, not to Company Admins.
- Show success and failure with a Mantine notification, as iCTRL's `BugReportDialog` does.

## Report period picker

Reports use a period picker copied from iCTRL's `src/components/common/LogPeriodPicker.tsx` and `src/lib/logPeriod.ts`. A button reads "Period: All dates" and opens a "Choose period" dialog with start and end date inputs, a calendar, a banner "Available records: {earliest} to {latest}", dates outside that range disabled, loading and error states with a Retry button, and a narrow-screen layout. Port its `logPeriodPicker.test.tsx` too.

## Screens (console child issue)

| Screen | Roles | Purpose |
|---|---|---|
| Sign-in | all | email magic link |
| Live Board | Admin, Monitor | Journeys underway, next Check-in, flags, health banner, refreshes every 15 s |
| Flagged Check-ins | Monitor | list; closing one requires a written description |
| Journey detail | Admin, Monitor, Approver | timeline of messages and states |
| Approvals | Approver | pending Journeys, Approve or Deny |
| Reports | Admin, Monitor, Approver | period picker, on-screen table, CSV download |
| Settings | Admin | people and roles, Fallback lists, thresholds, timings, credentials |

## Rules

- All UI strings live in `src/strings.ts`. English only for now, Canadian spelling.
- Server components fetch data on the server. Client components call route handlers, never the database.
- Check roles on the server with Better Auth `hasPermission` before returning data. Hiding a button is not access control.
- Forms use `@mantine/form` with the same zod schema as the route handler.
- Credentials are write-only in the UI: show "Saved" and a Replace button, never the value.
- Accessibility: every control has a label, the focus order follows the visual order, colour is never the only signal (flags also carry an icon and text).
- Test with the Mantine render helper pattern from iCTRL's `src/test/render.tsx`.
