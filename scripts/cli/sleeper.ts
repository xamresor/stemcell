// Sleep beside the queue. A message wakes the sleeper at once, and nobody comes to look in between.
import type { ClockPort, DeliveryPort } from "@stem-cell/medium";

/**
 * The longest sleep. A process says that it is alive only from its work loop (cell/src/liveness.ts), so it turns over now
 * and then. That is also the way out should a ring ever get lost.
 */
const TURN_OVER_MS = 10_000;

export class Sleeper {
  private rang = false;
  private wake: () => void = () => {};
  private readonly stopListening: () => void;

  constructor(
    private readonly delivery: DeliveryPort,
    private readonly clock: ClockPort,
  ) {
    this.stopListening = delivery.onWork(this.ring);
  }

  /** For what the queue knows nothing of: a worker has ended, somebody asks this process to stop. */
  readonly ring = (): void => {
    this.rang = true;
    this.wake();
  };

  /** Until it rings, a message comes due, or `untilMs`. A ring since the last sleep counts: it is not slept through. */
  async sleep(untilMs = Infinity): Promise<void> {
    if (!this.rang) {
      const now = this.clock.now();
      const ms = Math.min(TURN_OVER_MS, untilMs - now, (this.delivery.nextDueMs() ?? Infinity) - now);
      await new Promise<void>((done) => {
        const alarm = setTimeout(done, Math.max(0, ms));
        this.wake = () => {
          clearTimeout(alarm);
          done();
        };
      });
      this.wake = () => {};
    }
    this.rang = false;
  }

  close(): void {
    this.stopListening();
  }
}
