// The budget ledger: a conserved pool from which owners take allotments.
//
// A model's price is known only after the call, so the flow is authorize(cap) before → capture
// (actual) after. remaining() counts live holds, so two cells cannot promise the same euro twice,
// and a holder that dies mid-call has its promise expire back into the pool.
//
// authorize() returning null IS the brake. There is no overdraft and no "try anyway": a cell that
// cannot afford its next call goes to anabiosis, which is a legal outcome (invariant 9).
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase, type SqlDatabase } from "./sqlite.js";
import { realClock } from "./clock.js";
import { ClockWatermark } from "./clock-watermark.js";
import { migrate, BUDGET_LADDER } from "./migrate.js";
import type { BudgetHold, BudgetPort, ClockPort } from "./ports.js";

export class Ledger implements BudgetPort {
  private readonly db: SqlDatabase;
  private readonly clock: ClockPort;
  private readonly watermark: ClockWatermark;

  constructor(path: string, opts: { limitUsd?: number; defaultLimitUsd?: number; clock?: ClockPort } = {}) {
    // The same gap the spool had: a brand-new cell has no out/ yet, the ledger is constructed before
    // the boot gate creates it, and SQLite will not create a missing directory. The first run of the
    // first cell the organism ever forged died exactly here.
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path);
    this.clock = opts.clock ?? realClock;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
    `);
    migrate(this.db, BUDGET_LADDER, { label: "budget" });
    // A hold expiring is how a promise made by a dead holder returns to the pool. That expiry is a
    // wall-clock instant, so a backwards NTP step stops it happening: the money stays promised to
    // nobody and authorize() starts refusing calls the organism can afford. Same repair as the spool.
    this.watermark = new ClockWatermark(this.db, [{ table: "holds", column: "expires_at" }]);
    if (opts.limitUsd !== undefined) this.setLimit(opts.limitUsd);
    // Only a store that has never been given a limit takes the default: opening it to look must not change it.
    else this.db.prepare(`INSERT OR IGNORE INTO meta (k, v) VALUES ('limit', ?)`).run(opts.defaultLimitUsd ?? 0);
  }

  /** One writer by convention: the allocator, or the human. Cells only read. */
  setLimit(usd: number): void {
    if (!Number.isFinite(usd) || usd < 0) throw new Error(`budget: the limit must be a number of dollars, got ${usd} (STEM_CELL_BUDGET)`);
    this.db.prepare(`INSERT INTO meta (k, v) VALUES ('limit', ?) ON CONFLICT(k) DO UPDATE SET v = ?`).run(usd, usd);
  }

  limit(): number {
    return (this.db.prepare(`SELECT v FROM meta WHERE k = 'limit'`).get() as { v: number } | undefined)?.v ?? 0;
  }

  /** Money actually gone. */
  spent(): number {
    return (this.db.prepare(`SELECT COALESCE(SUM(actual_usd), 0) AS s FROM holds WHERE status = 'captured'`).get() as { s: number }).s;
  }

  /** Still promisable = limit − captured − live holds, after expired promises return. */
  remaining(): number {
    this.reclaimExpired();
    return this.limit() - this.spent() - this.heldNow();
  }

  private heldNow(): number {
    return (this.db.prepare(`SELECT COALESCE(SUM(cap_usd), 0) AS h FROM holds WHERE status = 'held'`).get() as { h: number }).h;
  }

  /** Transactional: two owners racing for the last euro cannot both win. */
  authorize(owner: string, capUsd: number, lifeMs = 15 * 60_000): BudgetHold | null {
    if (capUsd <= 0) throw new Error(`budget: cap must be positive, got ${capUsd}`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.reclaimExpired();
      if (this.spent() + this.heldNow() + capUsd > this.limit()) {
        this.db.exec("COMMIT");
        return null;
      }
      const id = randomUUID();
      const now = this.clock.now();
      this.db
        .prepare(`INSERT INTO holds (id, owner, cap_usd, status, created_at, expires_at) VALUES (?, ?, ?, 'held', ?, ?)`)
        .run(id, owner, capUsd, now, now + lifeMs);
      this.db.exec("COMMIT");
      return { holdId: id, owner, capUsd };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  capture(holdId: string, actualUsd: number): void {
    const row = this.db.prepare(`SELECT cap_usd, status FROM holds WHERE id = ?`).get(holdId) as
      | { cap_usd: number; status: string }
      | undefined;
    if (!row) throw new Error(`budget: no hold ${holdId}`);
    if (row.status !== "held") throw new Error(`budget: hold ${holdId} is ${row.status}, cannot capture`);
    this.db.prepare(`UPDATE holds SET status = 'captured', actual_usd = ? WHERE id = ?`).run(actualUsd, holdId);
    if (actualUsd > row.cap_usd) {
      // The adapter's job was to kill the call at the cap, so a bigger actual means that enforcement
      // failed. Record it honestly first — spent() must never flatter us — then shout.
      throw new Error(`budget: actual ${actualUsd} exceeded cap ${row.cap_usd} on ${holdId} (recorded; enforce the kill)`);
    }
  }

  release(holdId: string): void {
    this.db.prepare(`UPDATE holds SET status = 'released' WHERE id = ? AND status = 'held'`).run(holdId);
  }

  private reclaimExpired(): void {
    const now = this.clock.now();
    this.watermark.sync(now);
    this.db.prepare(`UPDATE holds SET status = 'expired' WHERE status = 'held' AND expires_at <= ?`).run(now);
  }

  close(): void {
    this.db.close();
  }
}
