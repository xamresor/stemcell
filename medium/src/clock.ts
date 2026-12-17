import type { ClockPort } from "./ports.js";

export const realClock: ClockPort = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * A clock a test owns. `sleep` returns immediately and advances the clock instead of the wall —
 * so a lease expiry, a retry backoff and an hourly quota are all testable in microseconds, and
 * nobody is ever tempted to write a real setTimeout into a suite.
 */
export function fixedClock(startMs = Date.parse("2026-08-01T06:00:00.000Z")): ClockPort & { advance(ms: number): void } {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}
