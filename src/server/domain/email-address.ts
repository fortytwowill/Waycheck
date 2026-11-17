import { z } from 'zod';

/**
 * Whether a From setting is something a provider will accept: `a@b.co`, or
 * `Name <a@b.co>`. A host with no dot (`no-reply@localhost`) is refused, as a
 * provider refuses it too. The same rule runs in the Settings form and the API,
 * because a disabled button is not a validation.
 */

const DISPLAY_NAME_ADDRESS = /^[^<>]*<([^<>]+)>$/;

export function isUsableFromAddress(value: string): boolean {
  const trimmed = value.trim();
  const bracketed = DISPLAY_NAME_ADDRESS.exec(trimmed);
  const address = (bracketed?.[1] ?? trimmed).trim();
  return z.email().safeParse(address).success;
}
