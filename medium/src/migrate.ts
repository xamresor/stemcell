// Schema versioning for the stores that outlive a release.
//
// `out/` is linked into every release rather than shipped inside one, which is the only way an upgrade
// does not start a new life — and it is also why the schema needs a version. Two releases with
// different ideas about the shape of `messages` will meet over the same file sooner or later.
//
// Upgrading is the easy half. The hard half is that a landing can be UNDONE: land.ts flips the
// `current` symlink back to the previous release within seconds of a red health check, and that
// release is older code meeting a newer schema. So the ladder has both rails, and the rules are:
//
//   · Older code must never quietly proceed against a newer schema. It refuses, loudly, naming what
//     to run. A dropped column read as NULL is a corruption that surfaces days later; a refusal to
//     boot surfaces now.
//   · Therefore stepping DOWN happens before the symlink flips, run by the NEWER release — the only
//     one that knows what its own migration did. It is still on disk at that moment. See
//     `scripts/schema.ts` and the rollback path in `scripts/land.ts`.
//
// Version 1 is "the shape as it stood when this file was written". Its `up` is idempotent
// (CREATE TABLE IF NOT EXISTS throughout) so that a store already deployed at user_version 0 adopts
// version 1 by being stamped, not by being rebuilt.
import type { SqlDatabase } from "./sqlite.js";

export interface Migration {
  /** the version this step brings the database TO; the ladder must be 1..N with no gaps */
  version: number;
  up(db: SqlDatabase): void;
  /** must return the schema to `version - 1`. A migration with no honest down is a migration you cannot roll back. */
  down(db: SqlDatabase): void;
}

export interface MigrateResult {
  from: number;
  to: number;
  /** the versions stepped through, in the order they were applied */
  applied: number[];
}

export function schemaVersion(db: SqlDatabase): number {
  return Number((db.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version);
}

function stamp(db: SqlDatabase, version: number): void {
  // PRAGMA does not take a bound parameter, so this is interpolated — hence the guard. The value is
  // ours, never a caller's, but a number check costs nothing and documents the reason.
  if (!Number.isInteger(version) || version < 0) throw new Error(`migrate: refusing to stamp a non-integer version ${version}`);
  db.exec(`PRAGMA user_version = ${version}`);
}

function checkLadder(ladder: Migration[]): Migration[] {
  const sorted = [...ladder].sort((a, b) => a.version - b.version);
  sorted.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migrate: the ladder must be 1..N with no gaps — found ${m.version} at position ${i + 1}`);
  });
  return sorted;
}

/**
 * Bring `db` to `target` (the top of the ladder by default), one step at a time, each step in its own
 * transaction so a failure leaves a version that is true.
 *
 * `label` names the store in error messages — "bus", "events", "budget" — because the person reading
 * the refusal is holding a rollback that just failed and needs to know which file to step down.
 */
export function migrate(db: SqlDatabase, ladder: Migration[], opts: { target?: number; label?: string } = {}): MigrateResult {
  const steps = checkLadder(ladder);
  const top = steps.length;
  const label = opts.label ?? "store";
  const target = opts.target ?? top;
  if (target < 0 || target > top) throw new Error(`migrate(${label}): target ${target} is outside the ladder 0..${top}`);

  const from = schemaVersion(db);
  const applied: number[] = [];

  if (from > top && opts.target === undefined) {
    throw new Error(
      `migrate(${label}): this database is at schema ${from} and this release only knows ${top}. ` +
        `It was written by a NEWER release. Refusing to open it — run the newer release's ` +
        `\`scripts/schema.ts --down-to ${top}\` before rolling back to this one.`,
    );
  }

  for (let v = from + 1; v <= target; v++) {
    const step = steps[v - 1]!;
    db.exec("BEGIN IMMEDIATE");
    try {
      // asked again with the store in hand: another process may have taken this step while this one waited for it
      if (schemaVersion(db) >= v) {
        db.exec("ROLLBACK");
        continue;
      }
      step.up(db);
      stamp(db, v);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`migrate(${label}): up to ${v} failed — ${(e as Error).message}`, { cause: e });
    }
    applied.push(v);
  }

  for (let v = from; v > target; v--) {
    const step = steps[v - 1];
    if (!step) throw new Error(`migrate(${label}): cannot step down from ${v} — this release does not know that migration`);
    db.exec("BEGIN IMMEDIATE");
    try {
      step.down(db);
      stamp(db, v - 1);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`migrate(${label}): down from ${v} failed — ${(e as Error).message}`, { cause: e });
    }
    applied.push(v - 1);
  }

  return { from, to: schemaVersion(db), applied };
}

// ── the ladders ───────────────────────────────────────────────────────────────
//
// One per store that survives a release. They live together rather than next to each store so that
// `scripts/schema.ts` can step every file in `out/` without importing three classes and, more to the
// point, without CONSTRUCTING them — a constructor that migrates on open cannot be the thing you call
// to migrate down.

/** The shape of the wire as of 3.3.0, plus the backwards-clock watermark. */
export const BUS_LADDER: Migration[] = [
  {
    version: 1,
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          seq           INTEGER PRIMARY KEY AUTOINCREMENT,
          to_cell       TEXT NOT NULL,
          idem_key      TEXT NOT NULL,
          type          TEXT NOT NULL,
          body          TEXT NOT NULL,
          status        TEXT NOT NULL DEFAULT 'pending', -- pending|waiting|processing|done|dead|dropped
          attempts      INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL DEFAULT 0,
          lease_until   INTEGER NOT NULL DEFAULT 0,
          created_at    INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS dedupe ON messages(to_cell, idem_key);
        CREATE INDEX IF NOT EXISTS claim ON messages(to_cell, status, next_retry_at);
        CREATE TABLE IF NOT EXISTS outputs (
          seq        INTEGER PRIMARY KEY AUTOINCREMENT,
          from_cell  TEXT NOT NULL,
          type       TEXT NOT NULL,
          body       TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS clock_watermark (
          id      INTEGER PRIMARY KEY CHECK (id = 1),
          seen_at INTEGER NOT NULL
        );
      `),
    // Down from the baseline means "unmake the wire", and no rollback ever wants that: the messages
    // in it are owed to someone. Version 0 is "before this file existed", and the tables are
    // compatible with it, so the honest down is to stamp and keep the data.
    down: () => {},
  },
  {
    // A message may be told to wait for its time (2026-12-23), under a status of its own: 'waiting'. The table is the
    // same. An older release claims 'pending' only and would never offer these, so on the way down they become that:
    // it still keeps their time, and only counts them as backlog.
    //
    // And everybody may be told to rest: while a copy of the instance is made, or because it lives elsewhere now.
    version: 2,
    up: (db) => db.exec(`CREATE TABLE IF NOT EXISTS pause (id INTEGER PRIMARY KEY CHECK (id = 1), until_ms INTEGER NOT NULL, why TEXT NOT NULL)`),
    down: (db) => db.exec(`UPDATE messages SET status = 'pending' WHERE status = 'waiting'; DROP TABLE IF EXISTS pause`),
  },
];

/** The journal as an indexed store. */
export const EVENTS_LADDER: Migration[] = [
  {
    version: 1,
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS events (
          seq   INTEGER PRIMARY KEY AUTOINCREMENT,
          ts    TEXT NOT NULL,
          cell  TEXT,
          step  TEXT,
          kind  TEXT,
          body  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS by_cell ON events(cell, seq);
        CREATE INDEX IF NOT EXISTS by_ts ON events(ts);
      `),
    down: () => {},
  },
];

/** The budget ledger. */
export const BUDGET_LADDER: Migration[] = [
  {
    version: 1,
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS holds (
          id         TEXT PRIMARY KEY,
          owner      TEXT NOT NULL,
          cap_usd    REAL NOT NULL,
          actual_usd REAL,
          status     TEXT NOT NULL DEFAULT 'held', -- held|captured|released|expired|assumed
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS live ON holds(status, expires_at);
        CREATE TABLE IF NOT EXISTS clock_watermark (
          id      INTEGER PRIMARY KEY CHECK (id = 1),
          seen_at INTEGER NOT NULL
        );
      `),
    down: () => {},
  },
];

/** What unfinished messages have already got done. */
export const PROGRESS_LADDER: Migration[] = [
  {
    version: 1,
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS progress (
          cell TEXT NOT NULL,
          key  TEXT NOT NULL,
          step TEXT NOT NULL,
          body TEXT NOT NULL,
          at   INTEGER NOT NULL,
          PRIMARY KEY (cell, key, step)
        );
      `),
    down: () => {},
  },
];

/** Every store in `out/` that carries a schema, by file name. `scripts/schema.ts` walks this. */
export const LADDERS: { file: string; label: string; ladder: Migration[] }[] = [
  { file: "bus.sqlite", label: "bus", ladder: BUS_LADDER },
  { file: "events.sqlite", label: "events", ladder: EVENTS_LADDER },
  { file: "budget.sqlite", label: "budget", ladder: BUDGET_LADDER },
  { file: "progress.sqlite", label: "progress", ladder: PROGRESS_LADDER },
];
