// The journal as an indexed store, because every projection reads the recent past and a plain file can
// only be read whole.
//
// Measured on the file journal before this existed: the organism view took 48 ms over a thousand events,
// 141 ms over ten thousand, and 1758 ms over a hundred thousand — it read and parsed the entire log once
// PER CELL. Two events per run and one open page is over a thousand events an hour, so a week of normal
// use turns a page render into seconds. Nothing was wrong with the code; the store was the wrong shape.
//
// Same contract, different shape — which is the whole point of layer 1 being a set of ports. Every
// journal implementation passes the same suite, and nothing above here can tell which one it got.
//
// Two deliberate choices:
//
//   · the event is stored WHOLE as JSON, with only the fields we filter on lifted into columns. A journal
//     that parsed the message format would be a store with an opinion about its contents, which is the
//     mistake the delivery port was fixed for in v2.
//   · diagnostics live in the same table under kind = 'dtc', invisible to read() and visible to readRaw(),
//     exactly as they are in the file journal. One store, one order of events, one truth about what
//     happened when.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { realClock } from "./clock.js";
import { openDatabase, type SqlDatabase } from "./sqlite.js";
import { migrate, EVENTS_LADDER } from "./migrate.js";
import type { ClockPort, JournalFilter, JournalPort, StepEvent } from "./ports.js";

export class SqliteJournal implements JournalPort {
  private readonly db: SqlDatabase;

  constructor(
    path: string,
    private readonly clock: ClockPort = realClock,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000; -- the console, a pump and a health check read this at the same time
    `);
    // The shape — an events table storing each event WHOLE, indexed by the two questions every
    // projection asks — lives in migrate.ts, versioned, because this file outlives the release.
    migrate(this.db, EVENTS_LADDER, { label: "events" });
  }

  private insert(e: Record<string, unknown>): void {
    const row: Record<string, unknown> = { ts: new Date(this.clock.now()).toISOString(), ...e };
    this.db
      .prepare(`INSERT INTO events (ts, cell, step, kind, body) VALUES (?, ?, ?, ?, ?)`)
      .run(
        String(row.ts),
        typeof row.cell === "string" ? row.cell : null,
        typeof row.step === "string" ? row.step : null,
        typeof row.kind === "string" ? row.kind : null,
        JSON.stringify(row),
      );
  }

  append(e: Omit<StepEvent, "ts">): void {
    this.insert(e as Record<string, unknown>);
  }

  appendDtc(e: Record<string, unknown>): void {
    this.insert(e);
  }

  read(filter?: JournalFilter): StepEvent[] {
    return this.query(filter, "AND (kind IS NULL OR kind <> 'dtc')");
  }

  readRaw(filter?: JournalFilter): StepEvent[] {
    return this.query(filter, "");
  }

  /**
   * One statement, and the filter really is pushed down — `since` and `limit` are why this class exists.
   *
   * `limit` takes the TAIL and hands it back in order: a projection asking for "the last ten runs of this
   * step" wants them oldest-first once it has them, and getting that wrong would silently reverse a
   * stability measurement.
   */
  private query(filter: JournalFilter | undefined, kindClause: string): StepEvent[] {
    const where: string[] = ["1 = 1"];
    const params: unknown[] = [];
    if (filter?.cell) {
      where.push("cell = ?");
      params.push(filter.cell);
    }
    if (filter?.step) {
      where.push("step = ?");
      params.push(filter.step);
    }
    if (filter?.since) {
      where.push("ts >= ?");
      params.push(filter.since);
    }
    const sql = `SELECT body FROM events WHERE ${where.join(" AND ")} ${kindClause} ORDER BY seq DESC${filter?.limit !== undefined ? " LIMIT ?" : ""}`;
    if (filter?.limit !== undefined) params.push(filter.limit);
    const rows = this.db.prepare(sql).all(...params) as { body: string }[];
    return rows.reverse().map((r) => JSON.parse(r.body) as StepEvent);
  }

  /** How many events are stored. Cheap, and the one number a "should I prune?" report needs. */
  count(): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number | bigint }).n);
  }

  /**
   * Take over from a file journal without losing the past.
   *
   * An instance that has been running has its history in `events.jsonl`, and the projections that matter
   * — stability, codability, the human inbox — are computed from it. Switching stores without this would
   * silently make the organism forget everything it had measured, which is the kind of upgrade that looks
   * like it worked.
   *
   * Idempotent by count: it imports only into an empty table.
   */
  importFrom(events: StepEvent[]): number {
    if (this.count() > 0) return 0;
    for (const e of events) {
      this.db
        .prepare(`INSERT INTO events (ts, cell, step, kind, body) VALUES (?, ?, ?, ?, ?)`)
        .run(
          String(e.ts),
          typeof e.cell === "string" ? e.cell : null,
          typeof e.step === "string" ? e.step : null,
          typeof (e as { kind?: unknown }).kind === "string" ? String((e as { kind?: unknown }).kind) : null,
          JSON.stringify(e),
        );
    }
    return events.length;
  }

  close(): void {
    this.db.close();
  }
}
