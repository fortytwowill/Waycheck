/** `HH:MM` in the viewer's locale for an ISO instant, or a dash when there is none. Pass `zone` to read it in the Company's time zone. */
export function clockTime(iso: string | null, zone?: string): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: zone });
}

/** Date and time in the viewer's locale for an ISO instant, or a dash when there is none. */
export function clockDateTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}
