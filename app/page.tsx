import { redirect } from 'next/navigation';

/**
 * The Console is the web front door. A signed-in user lands on the Live Board;
 * everyone else continues from there to `/sign-in`.
 */
export default function HomePage(): never {
  redirect('/console/live-board');
}
