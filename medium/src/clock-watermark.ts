// A wall clock is not monotonic, and every deadline in this layer is stored as a wall-clock instant.
//
// The failure it causes is silent and total. A lease is written as `now + leaseMs`; NTP steps the
// clock an hour into the past; every stored deadline is now an hour further away than it was meant
// to be. No lease expires, so no message is ever reclaimed, so a copy that died mid-run holds its
// work for an hour and nobody notices — the organism just goes quiet. The budget ledger has the same
// shape of bug: holds stop expiring, the pool never gets its promises back, and authorize() refuses
// calls the organism can actually afford.
//
// The fix is not "use a monotonic clock". These deadlines are compared ACROSS PROCESSES through a
// shared SQLite file, and a monotonic clock is per-process — two copies could not compare their
// numbers at all. So instead: remember the furthest-forward instant this store has ever seen, and
// when `now` comes back below it, shift the still-future deadlines down by exactly the same amount.
// A lease with 30 s left keeps 30 s left. The jump is neutralised rather than absorbed.
//
// A FORWARD jump needs no repair — deadlines simply arrive early, leases get reclaimed sooner than
// intended, and the fence in `complete`/`fail` is what keeps that safe. Only backwards freezes.
import type { SqlDatabase } from "./sqlite.js";

/** Below this, a backwards step is not worth a write: the freeze it causes is shorter than a poll. */
const TOLERANCE_MS = 1000;
/** Don't rewrite the mark on every single call — a mark up to this stale costs at most this much freeze. */
const GRANULARITY_MS = 1000;

export interface Deadline {
  table: string;
  /** an INTEGER ms column holding a wall-clock instant; 0 or NULL means "no deadline" */
  column: string;
}

export class ClockWatermark {
  /**
   * The `clock_watermark` table is declared by the store's ladder in migrate.ts, not here — one owner
   * per piece of schema, so a migration can be written against a shape that is stated in one place.
   * Construct this after the store has been migrated.
   */
  constructor(
    private readonly db: SqlDatabase,
    private readonly deadlines: Deadline[],
  ) {}

  /**
   * Call this before comparing `now` against any of the stored deadlines — and, where the comparison
   * is transactional, call it inside the same transaction.
   *
   * Returns how many ms of backwards jump were repaired (0 for the normal case), so a caller that
   * wants to say so in the journal can.
   */
  sync(now: number): number {
    const row = this.db.prepare(`SELECT seen_at FROM clock_watermark WHERE id = 1`).get() as { seen_at: number } | undefined;
    if (row === undefined) {
      this.db.prepare(`INSERT INTO clock_watermark (id, seen_at) VALUES (1, ?)`).run(now);
      return 0;
    }
    const delta = row.seen_at - now;
    if (delta <= TOLERANCE_MS) {
      if (-delta >= GRANULARITY_MS) this.db.prepare(`UPDATE clock_watermark SET seen_at = ? WHERE id = 1`).run(now);
      return 0;
    }
    // The clock went back. Pull every deadline that still looks future-dated back by the same amount,
    // so what remains of it is what was meant to remain.
    for (const d of this.deadlines) {
      this.db.prepare(`UPDATE ${d.table} SET ${d.column} = ${d.column} - ? WHERE ${d.column} > ?`).run(delta, now);
    }
    this.db.prepare(`UPDATE clock_watermark SET seen_at = ? WHERE id = 1`).run(now);
    return delta;
  }
}

/**
 * The same repair for a store that lives in memory. One process, so the mark is just a field — but
 * the semantics have to match exactly, because both implementations answer the same contract suite.
 */
export class MemoryWatermark {
  private seenAt: number | undefined;

  /** `shift` is handed the ms to subtract from every still-future deadline. */
  sync(now: number, shift: (deltaMs: number) => void): number {
    if (this.seenAt === undefined) {
      this.seenAt = now;
      return 0;
    }
    const delta = this.seenAt - now;
    if (delta <= TOLERANCE_MS) {
      if (-delta >= GRANULARITY_MS) this.seenAt = now;
      return 0;
    }
    shift(delta);
    this.seenAt = now;
    return delta;
  }
}
