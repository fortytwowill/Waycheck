/**
 * A validation outcome that carries its reason.
 *
 * Domain validation of a Traveller's text is not exceptional: an unparseable
 * answer is an ordinary event that costs one of MAX_BAD_INPUT strikes and
 * produces a re-prompt. Returning the reason keeps that flow explicit, while
 * CLAUDE.md's typed errors stay for programming faults such as a rejected
 * state transition.
 */
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}
