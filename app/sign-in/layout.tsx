import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// The page is a client component and cannot export metadata, so its title lives here.
export const metadata: Metadata = { title: 'Sign in' };

export default function SignInLayout({ children }: { children: ReactNode }) {
  return children;
}
