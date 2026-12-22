// Delivery over a shared SQLite spool: the default medium for one box.
//
// It is a WIRE. Queue, lease, dedupe, retry, bury — and no opinion whatsoever about what it
// carries. In v2 this class parsed the envelope to find the idempotency key, which made the wire an
// expert on the wire format; the day the envelope became an A2A task, the bus needed editing. Here
// the caller hands over a Wire (dedupe key + type + opaque body) and this file contains no JSON.parse.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openDatabase, type SqlDatabase } from "./sqlite.js";
import { realClock } from "./clock.js";
import { ClockWatermark } from "./clock-watermark.js";
import { migrate, BUS_LADDER } from "./migrate.js";
import type { Claimed, ClockPort, DeliveryPort, Wire } from "./ports.js";

export interface SpoolOptions {
  /** base retry backoff in ms, doubling per attempt */
  baseRetryMs?: number;
  maxAttempts?: number;
  /** an expired lease means the holder died mid-run and the message is reclaimable by any copy */
  leaseMs?: number;
  clock?: ClockPort;
}

export class Spool implements DeliveryPort {
  private readonly db: SqlDatabase;
  private readonly baseRetryMs: number;
  private readonly maxAttempts: number;
  readonly leaseMs: number;
  private readonly clock: ClockPort;
  private readonly watermark: ClockWatermark;

  constructor(path: string, opts: SpoolOptions = {}) {
    // A freshly landed release has no out/ yet — deployment data never ships inside the package —
    // and SQLite will not create a missing directory. Every other writer mkdirs first; this one did
    // not, so a brand-new organism could not open its own wire. Caught by the landing health gate
    // on 2026-07-31, and the reason that gate exists.
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path);
    this.baseRetryMs = opts.baseRetryMs ?? 1000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.leaseMs = opts.leaseMs ?? 120_000;
    this.clock = opts.clock ?? realClock;
    // Connection settings, not schema — they are not part of the ladder and cannot run inside its
    // transactions.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000; -- several copies of a cell share this file (mitosis)
    `);
    // The shape lives in migrate.ts, versioned, because this file outlives every release that opens it.
    migrate(this.db, BUS_LADDER, { label: "bus" });
    // Both deadline columns here are wall-clock instants, and a wall clock steps backwards. See
    // clock-watermark.ts: without this, one NTP correction freezes every lease in the file.
    this.watermark = new ClockWatermark(this.db, [
      { table: "messages", column: "lease_until" },
      { table: "messages", column: "next_retry_at" },
    ]);
  }

  enqueue(toCell: string, msg: Wire): boolean {
    const res = this.db
      .prepare(`INSERT OR IGNORE INTO messages (to_cell, idem_key, type, body, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(toCell, msg.idemKey, msg.type, msg.body, this.clock.now());
    return Number(res.changes) > 0;
  }

  isDuplicate(toCell: string, idemKey: string): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM messages WHERE to_cell = ? AND idem_key = ?`).get(toCell, idemKey) !== undefined;
  }

  /**
   * Claim the next message, transactionally, with a lease. Safe with several copies of one cell on
   * one spool: an expired lease means the holder died mid-run, so the message is reclaimable — and
   * the reclaim counts as an attempt, so a poison message that keeps killing workers goes dead and
   * surfaces on the dead counter instead of looping forever.
   */
  claimNext(cell: string, idemKey?: string): Claimed | undefined {
    const now = this.clock.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Inside the transaction, because the repair and the comparison it protects must not be
      // separable: another copy claiming between the two would read half-healed deadlines.
      this.watermark.sync(now);
      for (;;) {
        const row = this.db
          .prepare(
            `SELECT seq, to_cell, body, attempts, status FROM messages
             WHERE to_cell = ? AND (? IS NULL OR idem_key = ?) AND (
               (status = 'pending' AND next_retry_at <= ?)
               OR (status = 'processing' AND lease_until <= ?)
             ) ORDER BY seq LIMIT 1`,
          )
          .get(cell, idemKey ?? null, idemKey ?? null, now, now) as { seq: number; to_cell: string; body: string; attempts: number; status: string } | undefined;
        if (!row) {
          this.db.exec("COMMIT");
          return undefined;
        }
        const reclaim = row.status === "processing";
        const attempts = reclaim ? row.attempts + 1 : row.attempts;
        if (reclaim && attempts >= this.maxAttempts) {
          this.db.prepare(`UPDATE messages SET status = 'dead', attempts = ? WHERE seq = ?`).run(attempts, row.seq);
          continue; // buried; keep looking for live work
        }
        this.db
          .prepare(`UPDATE messages SET status = 'processing', attempts = ?, lease_until = ? WHERE seq = ?`)
          .run(attempts, now + this.leaseMs, row.seq);
        this.db.exec("COMMIT");
        return { seq: row.seq, toCell: row.to_cell, body: row.body, attempts };
      }
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * THE FENCE. `attempts` is what the claimer was handed, and a reclaim increments it — so a copy whose
   * lease expired carries a number that no longer matches, its UPDATE touches nothing, and it is told.
   *
   * Without this the sequence is: copy A claims seq 7 · A goes slow · the lease expires · B reclaims 7 and
   * starts working · A finishes and marks 7 done · B finishes and marks it done again. One message, two
   * workers, and the store agreed with both of them.
   */
  complete(seq: number, attempts?: number): boolean {
    const res =
      attempts === undefined
        ? this.db.prepare(`UPDATE messages SET status = 'done' WHERE seq = ?`).run(seq)
        : this.db.prepare(`UPDATE messages SET status = 'done' WHERE seq = ? AND attempts = ? AND status = 'processing'`).run(seq, attempts);
    return Number(res.changes) > 0;
  }

  fail(seq: number, attempts?: number): "retry" | "dead" | "stale" {
    const row = this.db.prepare(`SELECT attempts, status FROM messages WHERE seq = ?`).get(seq) as { attempts: number; status: string } | undefined;
    if (!row) throw new Error(`spool: no message seq=${seq}`);
    // the same fence: a failure reported by a copy that no longer owns the message is not news, and
    // acting on it would burn one of somebody else's attempts
    if (attempts !== undefined && (row.attempts !== attempts || row.status !== "processing")) return "stale";
    const next = row.attempts + 1;
    if (next >= this.maxAttempts) {
      this.db.prepare(`UPDATE messages SET status = 'dead', attempts = ? WHERE seq = ?`).run(next, seq);
      return "dead";
    }
    const delay = this.baseRetryMs * 2 ** (next - 1);
    this.db
      .prepare(`UPDATE messages SET status = 'pending', attempts = ?, next_retry_at = ? WHERE seq = ?`)
      .run(next, this.clock.now() + delay, seq);
    return "retry";
  }

  renew(seq: number, attempts: number): boolean {
    const res = this.db
      .prepare(`UPDATE messages SET lease_until = ? WHERE seq = ? AND attempts = ? AND status = 'processing'`)
      .run(this.clock.now() + this.leaseMs, seq, attempts);
    return Number(res.changes) > 0;
  }

  defer(seq: number, attempts: number, delayMs: number): boolean {
    const res = this.db
      .prepare(`UPDATE messages SET status = 'pending', next_retry_at = ? WHERE seq = ? AND attempts = ? AND status = 'processing'`)
      .run(this.clock.now() + delayMs, seq, attempts);
    return Number(res.changes) > 0;
  }

  depth(cell: string): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_cell = ? AND status IN ('pending','processing')`)
        .get(cell) as { n: number }
    ).n;
  }

  deadCount(cell: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_cell = ? AND status = 'dead'`).get(cell) as { n: number }).n;
  }

  recordOutput(fromCell: string, msg: Wire): void {
    this.db
      .prepare(`INSERT INTO outputs (from_cell, type, body, created_at) VALUES (?, ?, ?, ?)`)
      .run(fromCell, msg.type, msg.body, this.clock.now());
  }

  lastOutputSeq(fromCell: string): number {
    return (this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM outputs WHERE from_cell = ?`).get(fromCell) as { m: number }).m;
  }

  outputsSince(fromCell: string, sinceSeq: number): { seq: number; body: string }[] {
    return this.db
      .prepare(`SELECT seq, body FROM outputs WHERE from_cell = ? AND seq > ? ORDER BY seq LIMIT 100`)
      .all(fromCell, sinceSeq) as { seq: number; body: string }[];
  }

  /**
   * Forget settled history: `done` messages and output rows older than the cutoff.
   *
   * Never touches pending, processing or dead. Unfinished work is still owed to someone, and a dead
   * letter is the only trace of a poison message — both must age out by being resolved, not by the
   * clock. This lives here rather than in a cell because the tables belong to the wire: the first
   * cell the organism ever forged wrote its own DELETE against them, and that is why a human reads
   * a forged cell before it is adopted.
   */
  prune(cutoffMs: number): { messages: number; outputs: number } {
    const messages = Number(this.db.prepare(`DELETE FROM messages WHERE status = 'done' AND created_at < ?`).run(cutoffMs).changes);
    const outputs = Number(this.db.prepare(`DELETE FROM outputs WHERE created_at < ?`).run(cutoffMs).changes);
    return { messages, outputs };
  }

  close(): void {
    this.db.close();
  }
}
