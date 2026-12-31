// Delivery over a shared SQLite spool: the default medium for one box.
//
// It is a WIRE. Queue, lease, dedupe, retry, bury — and no opinion whatsoever about what it
// carries. In v2 this class parsed the envelope to find the idempotency key, which made the wire an
// expert on the wire format; the day the envelope became an A2A task, the bus needed editing. Here
// the caller hands over a Wire (dedupe key + type + opaque body) and this file contains no JSON.parse.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Bell } from "./bell.js";
import { openStore, type SqlDatabase } from "./sqlite.js";
import { realClock } from "./clock.js";
import { ClockWatermark } from "./clock-watermark.js";
import { migrate, BUS_LADDER } from "./migrate.js";
import type { Claimed, ClockPort, DeliveryPort, Lying, Untaken, Wire } from "./ports.js";

export interface SpoolOptions {
  /** base retry backoff in ms, doubling per attempt */
  baseRetryMs?: number;
  maxAttempts?: number;
  /** an expired lease means the holder died mid-run and the message is reclaimable by any copy */
  leaseMs?: number;
  clock?: ClockPort;
}

/** In the queue and due, or claimed by somebody whose lease has run out. Takes the time twice. */
const CLAIMABLE = "((status IN ('pending', 'waiting') AND next_retry_at <= ?) OR (status = 'processing' AND lease_until <= ?))";

export class Spool implements DeliveryPort {
  private readonly db: SqlDatabase;
  private readonly baseRetryMs: number;
  private readonly maxAttempts: number;
  readonly leaseMs: number;
  private readonly clock: ClockPort;
  private readonly watermark: ClockWatermark;
  private readonly bell: Bell;

  constructor(path: string, opts: SpoolOptions = {}) {
    // A freshly landed release has no out/ yet — deployment data never ships inside the package —
    // and SQLite will not create a missing directory. Every other writer mkdirs first; this one did
    // not, so a brand-new organism could not open its own wire. Caught by the landing health gate
    // on 2026-07-31, and the reason that gate exists.
    mkdirSync(dirname(path), { recursive: true });
    this.db = openStore(path);
    this.bell = new Bell(`${path}.bell`);
    this.baseRetryMs = opts.baseRetryMs ?? 1000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.leaseMs = opts.leaseMs ?? 120_000;
    this.clock = opts.clock ?? realClock;
    // The shape lives in migrate.ts, versioned, because this file outlives every release that opens it.
    migrate(this.db, BUS_LADDER, { label: "bus" });
    // Both deadline columns here are wall-clock instants, and a wall clock steps backwards. See
    // clock-watermark.ts: without this, one NTP correction freezes every lease in the file.
    this.watermark = new ClockWatermark(this.db, [
      { table: "messages", column: "lease_until" },
      { table: "messages", column: "next_retry_at" },
      { table: "pause", column: "until_ms" },
    ]);
  }

  /**
   * Until then nobody is offered a message, whichever process asks, and `why` is what they are told. What is being
   * worked on goes on to its end. Without an argument the pause is over.
   */
  pause(p?: { untilMs: number; why: string }): void {
    if (p) this.db.prepare(`INSERT OR REPLACE INTO pause (id, until_ms, why) VALUES (1, ?, ?)`).run(p.untilMs, p.why);
    else this.db.exec(`DELETE FROM pause`);
    this.bell.ring();
  }

  paused(): string | undefined {
    return (this.db.prepare(`SELECT why FROM pause WHERE until_ms > ?`).get(this.clock.now()) as { why: string } | undefined)?.why;
  }

  /** The cells that are working on a message at this moment. */
  atWork(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT to_cell FROM messages WHERE status = 'processing' AND lease_until > ?`).all(this.clock.now()) as { to_cell: string }[];
    return rows.map((r) => r.to_cell);
  }

  /** Every message that is not done yet, whenever its time comes. */
  owed(): Omit<Claimed, "attempts">[] {
    const rows = this.db.prepare(`SELECT seq, to_cell, body FROM messages WHERE status IN ('pending', 'waiting', 'processing') ORDER BY seq`).all() as { seq: number; to_cell: string; body: string }[];
    return rows.map((r) => ({ seq: r.seq, toCell: r.to_cell, body: r.body }));
  }

  /** Not to be done any more. It lies among the dead letters, where a person can see it. */
  bury(seq: number): void {
    this.db.prepare(`UPDATE messages SET status = 'dead' WHERE seq = ? AND status <> 'done'`).run(seq);
  }

  enqueue(toCell: string, msg: Wire, afterMs = 0): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(`INSERT OR IGNORE INTO messages (to_cell, idem_key, type, body, created_at, status, next_retry_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(toCell, msg.idemKey, msg.type, msg.body, now, afterMs > 0 ? "waiting" : "pending", afterMs > 0 ? now + afterMs : 0);
    const isNew = Number(res.changes) > 0;
    if (isNew) this.bell.ring();
    return isNew;
  }

  isDuplicate(toCell: string, idemKey: string): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM messages WHERE to_cell = ? AND idem_key = ?`).get(toCell, idemKey) !== undefined;
  }

  untaken(cell: string): Untaken | undefined {
    if (this.paused() !== undefined || this.atWork().includes(cell)) return undefined;
    const now = this.clock.now();
    const row = this.db
      .prepare(
        `SELECT type, idem_key AS idemKey, CASE status WHEN 'processing' THEN lease_until ELSE MAX(created_at, next_retry_at) END AS sinceMs
         FROM messages WHERE to_cell = ? AND ${CLAIMABLE} ORDER BY sinceMs, seq LIMIT 1`,
      )
      .get(cell, now, now) as Untaken | undefined;
    return row && { ...row };
  }

  onWork(wake: () => void): () => void {
    return this.bell.onRing(wake);
  }

  nextDueMs(): number | undefined {
    const now = this.clock.now();
    const pause = this.db.prepare(`SELECT until_ms AS at FROM pause WHERE until_ms > ?`).get(now) as { at: number } | undefined;
    const next = this.db
      .prepare(
        `SELECT MIN(at) AS at FROM (
           SELECT next_retry_at AS at FROM messages WHERE status IN ('pending', 'waiting') AND next_retry_at > ?
           UNION ALL SELECT lease_until FROM messages WHERE status = 'processing' AND lease_until > ?)`,
      )
      .get(now, now) as { at: number | null };
    return pause?.at ?? next.at ?? undefined;
  }

  /**
   * Claim the next message, transactionally, with a lease. Safe with several copies of one cell on
   * one spool: an expired lease means the holder died mid-run, so the message is reclaimable — and
   * the reclaim counts as an attempt, so a poison message that keeps killing workers goes dead and
   * surfaces on the dead counter instead of looping forever.
   */
  ready(): string[] {
    const now = this.clock.now();
    this.db.exec("BEGIN IMMEDIATE"); // the repair of the deadlines belongs to the question, as in claimNext
    try {
      this.watermark.sync(now);
      const rows = this.paused() ? [] : (this.db.prepare(`SELECT DISTINCT to_cell FROM messages WHERE ${CLAIMABLE}`).all(now, now) as { to_cell: string }[]);
      this.db.exec("COMMIT");
      return rows.map((r) => r.to_cell);
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  claimNext(cell: string, idemKey?: string): Claimed | undefined {
    const now = this.clock.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Inside the transaction, because the repair and the comparison it protects must not be
      // separable: another copy claiming between the two would read half-healed deadlines.
      this.watermark.sync(now);
      if (this.paused() !== undefined) {
        this.db.exec("COMMIT");
        return undefined;
      }
      for (;;) {
        const row = this.db
          .prepare(
            `SELECT seq, to_cell, body, attempts, status FROM messages
             WHERE to_cell = ? AND (? IS NULL OR idem_key = ?) AND ${CLAIMABLE} ORDER BY seq LIMIT 1`,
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
    this.bell.ring();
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
    this.bell.ring();
    return Number(res.changes) > 0;
  }

  depth(cell: string): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_cell = ? AND status IN ('pending','processing')`)
        .get(cell) as { n: number }
    ).n;
  }

  waiting(cell: string): { count: number; nextMs?: number } {
    const r = this.db.prepare(`SELECT COUNT(*) AS n, MIN(next_retry_at) AS at FROM messages WHERE to_cell = ? AND status = 'waiting'`).get(cell) as { n: number; at: number | null };
    return { count: r.n, ...(r.at === null ? {} : { nextMs: r.at }) };
  }

  holding(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT to_cell FROM messages WHERE status IN ('pending', 'waiting', 'processing') ORDER BY to_cell`).all() as { to_cell: string }[];
    return rows.map((r) => r.to_cell);
  }

  lying(cell: string): Lying[] {
    const rows = this.db
      .prepare(`SELECT seq, type, idem_key AS idemKey, created_at AS createdMs, attempts FROM messages WHERE to_cell = ? AND status = 'pending' ORDER BY seq`)
      .all(cell) as unknown as Lying[];
    return rows.map((r) => ({ ...r }));
  }

  drop(cell: string, seqs: number[]): number[] {
    const one = this.db.prepare(`UPDATE messages SET status = 'dropped' WHERE seq = ? AND to_cell = ? AND status = 'pending'`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const dropped = seqs.filter((seq) => Number(one.run(seq, cell).changes) > 0);
      this.db.exec("COMMIT");
      return dropped;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  deadCount(cell: string, sinceMs = 0): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE to_cell = ? AND status = 'dead' AND created_at >= ?`).get(cell, sinceMs) as { n: number }).n;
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
   * Forget settled history: `done` and `dropped` messages and output rows older than the cutoff.
   *
   * Never touches pending, waiting, processing or dead. Unfinished work is still owed to someone, and a dead
   * letter is the only trace of a poison message — both must age out by being resolved, not by the
   * clock. This lives here rather than in a cell because the tables belong to the wire: the first
   * cell the organism ever forged wrote its own DELETE against them, and that is why a human reads
   * a forged cell before it is adopted.
   */
  prune(cutoffMs: number): { messages: number; outputs: number } {
    const messages = Number(this.db.prepare(`DELETE FROM messages WHERE status IN ('done', 'dropped') AND created_at < ?`).run(cutoffMs).changes);
    const outputs = Number(this.db.prepare(`DELETE FROM outputs WHERE created_at < ?`).run(cutoffMs).changes);
    return { messages, outputs };
  }

  close(): void {
    this.db.close();
  }
}
