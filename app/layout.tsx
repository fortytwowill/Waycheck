import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';

import { ColorSchemeScript, mantineHtmlProps } from '@mantine/core';
import type { Metadata } from 'next';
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
  title: 'Waycheck',
  description: 'Journey management by SMS for people who travel by road.',
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="en-CA" {...mantineHtmlProps}>
      <head>
        {/* Prevents a flash of the wrong colour scheme before hydration. */}
        <ColorSchemeScript />
      </head>
      <body className={`${outfit.variable} ${jetBrainsMono.variable}`}>
        <Providers>
          {children}
          <BugReportFooter />
        </Providers>
      </body>
    </html>
  );
}
