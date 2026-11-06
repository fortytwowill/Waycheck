/**
 * Safety invariant 6: time is injected. This is the only module permitted to
 * construct a Date or read the wall clock; an eslint rule enforces that for
 * every other file. Domain and job code take a Clock so a test can place the
 * code at any instant without sleeping.
 */

export interface Clock {
  now(): Date;
}

/** The real clock. Used by the web process, the worker and the seed script. */
export const systemClock: Clock = {
  now: () => new Date(),
};

/**
 * A clock a test drives by hand. Every read returns a copy, so a caller that
 * mutates the Date it receives cannot move the clock underneath the test.
 */
export class FixedClock implements Clock {
  #currentMs: number;

  constructor(start: Date) {
    this.#currentMs = start.getTime();
  }

  now(): Date {
    return new Date(this.#currentMs);
  }

  /** Moves the clock forward. Minutes may be fractional. */
  advanceMinutes(minutes: number): void {
    this.#currentMs += Math.round(minutes * 60_000);
  }

  /** Moves the clock forward by whole seconds. */
  advanceSeconds(seconds: number): void {
    this.#currentMs += Math.round(seconds * 1_000);
  }

  /** Places the clock at an absolute instant. */
  set(instant: Date): void {
    this.#currentMs = instant.getTime();
  }
}
