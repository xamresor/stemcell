// Delivery with no bus at all — and this file is the reason R1 and R2 hold by construction.
//
// The rule is that a cell may be entered by a message or by call parameters, and that these are not
// two paths: parameters build an envelope and run the same code. A rule like that is usually kept by
// discipline, which means it is kept until someone is in a hurry. Here it is kept by there being
// nothing to be in a hurry about — "no bus" is not a branch in the layer above, it is this class.
//
// It implements the whole delivery contract, in process, for one run: dedupe, lease, retry, bury.
// A single cell on a laptop with no spool file gets identical semantics to fourteen cells sharing
// SQLite, and the code above cannot tell which one it was handed. That is what makes layer 1 a
// layer rather than a wish.
import { realClock } from "./clock.js";
import { MemoryWatermark } from "./clock-watermark.js";
import type { Claimed, ClockPort, DeliveryPort, Lying, Untaken, Wire } from "./ports.js";

interface Row {
  seq: number;
  toCell: string;
  idemKey: string;
  type: string;
  body: string;
  status: "pending" | "waiting" | "processing" | "done" | "dead" | "dropped";
  attempts: number;
  nextRetryAt: number;
  leaseUntil: number;
  createdAt: number;
}

export interface MemoryOptions {
  baseRetryMs?: number;
  maxAttempts?: number;
  leaseMs?: number;
  clock?: ClockPort;
}

export class MemoryDelivery implements DeliveryPort {
  private rows: Row[] = [];
  private outputs: { seq: number; fromCell: string; type: string; body: string; createdAt: number }[] = [];
  private seq = 0;
  private outSeq = 0;
  private readonly baseRetryMs: number;
  private readonly maxAttempts: number;
  readonly leaseMs: number;
  private readonly clock: ClockPort;
  /** the same backwards-clock repair the spool has — see clock-watermark.ts */
  private readonly watermark = new MemoryWatermark();
  private readonly sleepers = new Set<() => void>();

  constructor(opts: MemoryOptions = {}) {
    this.baseRetryMs = opts.baseRetryMs ?? 1000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.leaseMs = opts.leaseMs ?? 120_000;
    this.clock = opts.clock ?? realClock;
  }

  enqueue(toCell: string, msg: Wire, afterMs = 0): boolean {
    if (this.isDuplicate(toCell, msg.idemKey)) return false;
    this.rows.push({
      seq: ++this.seq,
      toCell,
      idemKey: msg.idemKey,
      type: msg.type,
      body: msg.body,
      status: afterMs > 0 ? "waiting" : "pending",
      attempts: 0,
      nextRetryAt: afterMs > 0 ? this.clock.now() + afterMs : 0,
      leaseUntil: 0,
      createdAt: this.clock.now(),
    });
    this.ring();
    return true;
  }

  isDuplicate(toCell: string, idemKey: string): boolean {
    return this.rows.some((r) => r.toCell === toCell && r.idemKey === idemKey);
  }

  /** Sorted by age. A deadline that a clock set back has moved is repaired first. */
  private claimable(now: number): Row[] {
    this.watermark.sync(now, (delta) => {
      for (const r of this.rows) {
        if (r.leaseUntil > now) r.leaseUntil -= delta;
        if (r.nextRetryAt > now) r.nextRetryAt -= delta;
      }
    });
    return this.rows.filter((r) => ((r.status === "pending" || r.status === "waiting") && r.nextRetryAt <= now) || (r.status === "processing" && r.leaseUntil <= now)).sort((a, b) => a.seq - b.seq);
  }

  ready(): string[] {
    return [...new Set(this.claimable(this.clock.now()).map((r) => r.toCell))];
  }

  private ring(): void {
    for (const wake of this.sleepers) setImmediate(wake); // after the caller is done, as with the spool
  }

  onWork(wake: () => void): () => void {
    this.sleepers.add(wake);
    return () => void this.sleepers.delete(wake);
  }

  nextDueMs(): number | undefined {
    const now = this.clock.now();
    const times = this.rows.flatMap((r) => (r.status === "processing" ? [r.leaseUntil] : r.status === "pending" || r.status === "waiting" ? [r.nextRetryAt] : []));
    const next = Math.min(...times.filter((t) => t > now));
    return Number.isFinite(next) ? next : undefined;
  }

  untaken(cell: string): Untaken | undefined {
    const now = this.clock.now();
    const free = this.claimable(now).filter((r) => r.toCell === cell);
    if (this.rows.some((r) => r.toCell === cell && r.status === "processing" && r.leaseUntil > now)) return undefined;
    const since = (r: Row): number => (r.status === "processing" ? r.leaseUntil : Math.max(r.createdAt, r.nextRetryAt));
    const oldest = free.sort((a, b) => since(a) - since(b))[0];
    return oldest && { type: oldest.type, idemKey: oldest.idemKey, sinceMs: since(oldest) };
  }

  claimNext(cell: string, idemKey?: string): Claimed | undefined {
    const now = this.clock.now();
    for (;;) {
      const row = this.claimable(now).find((r) => r.toCell === cell && (idemKey === undefined || r.idemKey === idemKey));
      if (!row) return undefined;
      const reclaim = row.status === "processing";
      const attempts = reclaim ? row.attempts + 1 : row.attempts;
      if (reclaim && attempts >= this.maxAttempts) {
        row.status = "dead";
        row.attempts = attempts;
        continue;
      }
      row.status = "processing";
      row.attempts = attempts;
      row.leaseUntil = now + this.leaseMs;
      return { seq: row.seq, toCell: row.toCell, body: row.body, attempts };
    }
  }

  complete(seq: number, attempts?: number): boolean {
    // the same fence the spool has: a claim whose attempts no longer match is not this copy's any more
    const row = attempts === undefined ? this.rows.find((r) => r.seq === seq) : this.held(seq, attempts);
    if (!row) return false;
    row.status = "done";
    return true;
  }

  fail(seq: number, attempts?: number): "retry" | "dead" | "stale" {
    const row = this.rows.find((r) => r.seq === seq);
    if (!row) throw new Error(`memory delivery: no message seq=${seq}`);
    // a failure reported by a copy that no longer owns the message would burn somebody else's attempt
    if (attempts !== undefined && (row.attempts !== attempts || row.status !== "processing")) return "stale";
    row.attempts += 1;
    if (row.attempts >= this.maxAttempts) {
      row.status = "dead";
      return "dead";
    }
    row.status = "pending";
    row.nextRetryAt = this.clock.now() + this.baseRetryMs * 2 ** (row.attempts - 1);
    this.ring();
    return "retry";
  }

  /** The message, only while this claim is still the one holding it. */
  private held(seq: number, attempts: number): Row | undefined {
    return this.rows.find((r) => r.seq === seq && r.attempts === attempts && r.status === "processing");
  }

  renew(seq: number, attempts: number): boolean {
    const row = this.held(seq, attempts);
    if (!row) return false;
    row.leaseUntil = this.clock.now() + this.leaseMs;
    return true;
  }

  defer(seq: number, attempts: number, delayMs: number): boolean {
    const row = this.held(seq, attempts);
    if (!row) return false;
    row.status = "pending";
    row.nextRetryAt = this.clock.now() + delayMs;
    this.ring();
    return true;
  }

  depth(cell: string): number {
    return this.rows.filter((r) => r.toCell === cell && (r.status === "pending" || r.status === "processing")).length;
  }

  waiting(cell: string): { count: number; nextMs?: number } {
    const times = this.rows.filter((r) => r.toCell === cell && r.status === "waiting").map((r) => r.nextRetryAt);
    return { count: times.length, ...(times.length ? { nextMs: Math.min(...times) } : {}) };
  }

  holding(): string[] {
    return [...new Set(this.rows.filter((r) => ["pending", "waiting", "processing"].includes(r.status)).map((r) => r.toCell))].sort();
  }

  lying(cell: string): Lying[] {
    return this.rows
      .filter((r) => r.toCell === cell && r.status === "pending")
      .map(({ seq, type, idemKey, createdAt, attempts }) => ({ seq, type, idemKey, createdMs: createdAt, attempts }));
  }

  drop(cell: string, seqs: number[]): number[] {
    const rows = this.rows.filter((r) => r.toCell === cell && r.status === "pending" && seqs.includes(r.seq));
    for (const r of rows) r.status = "dropped";
    return rows.map((r) => r.seq);
  }

  deadCount(cell: string, sinceMs = 0): number {
    return this.rows.filter((r) => r.toCell === cell && r.status === "dead" && r.createdAt >= sinceMs).length;
  }

  recordOutput(fromCell: string, msg: Wire): void {
    this.outputs.push({ seq: ++this.outSeq, fromCell, type: msg.type, body: msg.body, createdAt: this.clock.now() });
  }

  lastOutputSeq(fromCell: string): number {
    return this.outputs.filter((o) => o.fromCell === fromCell).reduce((m, o) => Math.max(m, o.seq), 0);
  }

  outputsSince(fromCell: string, sinceSeq: number): { seq: number; body: string }[] {
    return this.outputs
      .filter((o) => o.fromCell === fromCell && o.seq > sinceSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, 100)
      .map((o) => ({ seq: o.seq, body: o.body }));
  }

  prune(cutoffMs: number): { messages: number; outputs: number } {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !((r.status === "done" || r.status === "dropped") && r.createdAt < cutoffMs));
    const outsBefore = this.outputs.length;
    this.outputs = this.outputs.filter((o) => o.createdAt >= cutoffMs);
    return { messages: before - this.rows.length, outputs: outsBefore - this.outputs.length };
  }

  close(): void {
    /* nothing to close — which is the point */
  }
}
