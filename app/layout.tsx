import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './globals.css';

import { ColorSchemeScript, mantineHtmlProps } from '@mantine/core';
import type { Metadata, Viewport } from 'next';
import { JetBrains_Mono, Outfit } from 'next/font/google';
import type { ReactNode } from 'react';
import { BugReportFooter } from '@/components/bug-report-footer';
import { Providers } from './providers';

const outfit = Outfit({
  subsets: ['latin'],
  variable: '--font-outfit',
  display: 'swap',
});

const jetBrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'Waycheck', template: 'Waycheck - %s' },
  description: 'Journey management by SMS for people who travel by road.',
};

// `viewportFit: cover` lets the page reach the notch and the Dynamic Island, and
// that is what makes `env(safe-area-inset-*)` report real insets in globals.css.
// The default viewport meta already comes from Next.
export const viewport: Viewport = { viewportFit: 'cover' };

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="en-CA" {...mantineHtmlProps}>
      <head>
        {/* Prevents a flash of the wrong colour scheme before hydration. A browser
            extension can inject its own <script> into <head> ahead of this one;
            React then matches the two by tag and reports an attribute mismatch on
            every load (seen with a Chrome extension's popups-script.js). That
            warning is about someone else's node, so it is silenced on this
            element only. */}
        <ColorSchemeScript suppressHydrationWarning />
      </head>
      {/* Grammarly and similar extensions add attributes to <body> before React
          loads; the mismatch is theirs, so it is silenced on this element only. */}
      <body className={`${outfit.variable} ${jetBrainsMono.variable}`} suppressHydrationWarning>
        <Providers>
          {children}
          <BugReportFooter />
        </Providers>
      </body>
    </html>
  );
}
