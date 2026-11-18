import type { Metadata } from 'next';

import { NotFoundView } from '@/components/not-found-view';

/**
 * The 404 page: for an address no route answers, and for `notFound()`. The
 * content is a client component because only the browser knows the address
 * that was asked for and whether there is a page to go back to.
 */

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return <NotFoundView />;
}
