// The budget ledger: a conserved pool from which owners take allotments.
//
// A model's price is known only after the call, so the flow is authorize(cap) before → capture
// (actual) after. remaining() counts live holds, so two cells cannot promise the same euro twice,
// and a holder that dies mid-call has its promise expire back into the pool.
//
// authorize() returning null IS the brake. There is no overdraft and no "try anyway": a cell that
// cannot afford its next call goes to anabiosis, which is a legal outcome (invariant 9).
//
// Two limits, and the smaller one decides. The total never comes back by itself; the day's limit counts the last
// 24 hours, so work that waits for it goes on without anybody.
//
// UNKNOWN IS NOT ZERO (2026-12-23, the idea is AgentRun's). A call that started and was cut, or whose tool names no
// price, used to come back to the pool as free. Now its whole cap stays taken, under a status of its own: `assumed()`
// says how much of the pool is a guess, and `spent()` is still only what somebody named. An older release does not
// know the status and does not count it, so going back needs no migration.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase, type SqlDatabase } from "./sqlite.js";
import { realClock } from "./clock.js";
import { ClockWatermark } from "./clock-watermark.js";
import { migrate, BUDGET_LADDER } from "./migrate.js";
import type { BudgetHold, BudgetPort, ClockPort } from "./ports.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sums of floats: three times $0.10 is a hair more than $0.30, and a limit that was named as enough must be enough. */
const HAIR = 1e-9;

/** Dollars for a person: cents, and more digits only where cents would say nothing. */
const usd = (n: number): string => `$${Number.isInteger(n) ? n : n < 0.01 ? Number(n.toFixed(4)) : n.toFixed(2)}`;

export class Ledger implements BudgetPort {
  private readonly db: SqlDatabase;
  private readonly clock: ClockPort;
  private readonly watermark: ClockWatermark;
  private readonly dayLimitUsd: number | undefined;

  constructor(path: string, opts: { limitUsd?: number; defaultLimitUsd?: number; dayLimitUsd?: number; clock?: ClockPort } = {}) {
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
    if (opts.dayLimitUsd !== undefined && !(opts.dayLimitUsd >= 0)) throw new Error(`budget: the day's limit must be a number of dollars, got ${opts.dayLimitUsd} (budget_usd_per_day)`);
    this.dayLimitUsd = opts.dayLimitUsd;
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

  /** Money actually gone, as the tools named it. */
  spent(): number {
    return this.sum(`actual_usd`, `status = 'captured'`);
  }

  /** Taken for calls whose price nobody knows. */
  assumed(): number {
    return this.sum(`cap_usd`, `status = 'assumed'`);
  }

  dayLimit(): number | undefined {
    return this.dayLimitUsd;
  }

  /** Still promisable, after expired promises return: what the total leaves, or the day when that is less. */
  remaining(): number {
    this.reclaimExpired();
    return Math.min(this.leftInTotal(), this.leftToday());
  }

  private sum(column: "actual_usd" | "cap_usd", where: string, ...params: number[]): number {
    return (this.db.prepare(`SELECT COALESCE(SUM(${column}), 0) AS s FROM holds WHERE ${where}`).get(...params) as { s: number }).s;
  }

  private heldNow(): number {
    return this.sum(`cap_usd`, `status = 'held'`);
  }

  private leftInTotal(): number {
    return this.limit() - this.spent() - this.assumed() - this.heldNow();
  }

  private takenToday(): number {
    const since = this.clock.now() - DAY_MS;
    return this.sum(`actual_usd`, `status = 'captured' AND created_at > ?`, since) + this.sum(`cap_usd`, `status = 'assumed' AND created_at > ?`, since);
  }

  private leftToday(): number {
    return this.dayLimitUsd === undefined ? Infinity : this.dayLimitUsd - this.takenToday() - this.heldNow();
  }

  /** The refusal, with the number to change. "Refused" alone sends a person looking for which limit it was. */
  whyNot(capUsd: number): string | undefined {
    this.reclaimExpired();
    const total = this.leftInTotal();
    if (capUsd > total + HAIR) {
      const guessed = this.assumed();
      const held = this.heldNow();
      const taken = [`${usd(this.spent())} spent`, ...(guessed ? [`${usd(guessed)} counted for calls whose price is not known`] : []), ...(held ? [`${usd(held)} held by calls that run now`] : [])];
      const least = Math.ceil((this.limit() + capUsd - total) * 100 - HAIR * 100) / 100;
      return `the total budget is ${usd(this.limit())} (${taken.join(", ")}) and this call may take ${usd(capUsd)}: STEM_CELL_BUDGET must be at least ${least}`;
    }
    if (capUsd > this.leftToday() + HAIR) {
      return `the last 24 hours took ${usd(this.takenToday() + this.heldNow())} of ${usd(this.dayLimitUsd!)} a day, and this call may take ${usd(capUsd)}: it goes on by itself as the day passes, or raise budget_usd_per_day`;
    }
    return undefined;
  }

  /** Transactional: two owners racing for the last euro cannot both win. */
  authorize(owner: string, capUsd: number, lifeMs = 15 * 60_000): BudgetHold | null {
    if (capUsd <= 0) throw new Error(`budget: cap must be positive, got ${capUsd}`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.reclaimExpired();
      if (capUsd > Math.min(this.leftInTotal(), this.leftToday()) + HAIR) {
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
    // A hold lives fifteen minutes and a call may take longer; a guess may be followed by the real price. The money is
    // gone in both cases, so the price is written down. Only a settled hold is refused.
    if (row.status === "captured" || row.status === "released") throw new Error(`budget: hold ${holdId} is ${row.status}, cannot capture`);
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

  /** Also for a hold that has expired: its holder died, and whoever takes the work over says what the money did. */
  assume(holdId: string): void {
    this.db.prepare(`UPDATE holds SET status = 'assumed' WHERE id = ? AND status IN ('held', 'expired')`).run(holdId);
  }

  unsettled(owner: string): string[] {
    return (this.db.prepare(`SELECT id FROM holds WHERE owner = ? AND status IN ('held', 'expired')`).all(owner) as { id: string }[]).map((r) => r.id);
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
