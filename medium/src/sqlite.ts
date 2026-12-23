// The one place that knows which SQLite binding this runtime has.
//
// node ships `node:sqlite`; bun ships `bun:sqlite` and does not implement node's. Until v2 had a
// module like this, three files imported `node:sqlite` directly — which quietly decided that the
// organism can only ever run on node, a decision nobody had made. It surfaced by trying to compile
// a cell into a single binary (2026-08-01).
//
// Same rule the cells live by: one parameter-free implementation per rail, chosen at the edge, and
// the rest of the code never learns which one it got.
import { createRequire } from "node:module";

export interface SqlStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}

/** SQLite's own number of what went wrong, without the detail in its upper bytes. Undefined: the error is not SQLite's. */
export function sqliteCode(e: unknown): number | undefined {
  const { errcode, errno } = e as { errcode?: number; errno?: number }; // node says errcode, bun says errno
  const code = errcode ?? errno;
  return typeof code === "number" ? code & 0xff : undefined;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

export interface OpenOptions {
  /** a reader must not be able to write — an observer opens the ledger this way */
  readOnly?: boolean;
}

export function openDatabase(path: string, opts: OpenOptions = {}): SqlDatabase {
  const require = createRequire(import.meta.url);
  // a computed id, so a bundler cannot resolve the branch we are not taking at build time
  const moduleId = isBun ? "bun:sqlite" : "node:sqlite";
  const mod = require(moduleId) as Record<string, unknown>;

  if (isBun) {
    const Database = mod.Database as new (p: string, o?: { readonly?: boolean }) => {
      exec(sql: string): void;
      query(sql: string): SqlStatement;
      close(): void;
    };
    // node spells it readOnly, bun spells it readonly — the one difference worth a line of code
    const db = new Database(path, { readonly: opts.readOnly === true });
    return { exec: (sql) => db.exec(sql), prepare: (sql) => db.query(sql), close: () => db.close() };
  }
  const DatabaseSync = mod.DatabaseSync as new (p: string, o?: { readOnly?: boolean }) => SqlDatabase;
  return new DatabaseSync(path, { readOnly: opts.readOnly === true });
}

/** A whole copy of a store, also while others write to it. The new file must not be there yet. */
export function copyStore(from: string, to: string): void {
  const db = openDatabase(from, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    db.prepare("VACUUM INTO ?").run(to);
  } finally {
    db.close();
  }
}

/**
 * Puts the rows of another store in the place of this one's. Both have the same tables. The file stays the one it was,
 * because other processes have it open: whoever closes a store deletes the log beside it by name, and would delete the
 * log of a new file that had taken the name.
 */
export function replaceRows(path: string, from: string): void {
  const db = openStore(path);
  try {
    db.prepare("ATTACH ? AS other").run(from);
    db.exec("BEGIN IMMEDIATE");
    const tables = db.prepare(`SELECT name FROM other.sqlite_master WHERE type = 'table' AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence')`).all() as { name: string }[];
    // the counters go last: putting rows in moves them
    for (const { name } of tables.sort((a, b) => Number(a.name === "sqlite_sequence") - Number(b.name === "sqlite_sequence"))) {
      db.exec(`DELETE FROM main."${name}"; INSERT INTO main."${name}" SELECT * FROM other."${name}"`);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** What SQLite calls it when somebody else holds the file. */
export const BUSY = 5;
/**
 * How long a store is waited for. A writer holds it for some milliseconds. But whoever makes a new store writes to the
 * disk several times with it in hand, and on a memory card, or on a disk that somebody else keeps busy, each of these
 * can take a second: with 5 s here three of four commands ended with "database is locked" (2026-12-23). Less than it
 * takes to be called silent (cell/src/liveness.ts), because nothing else happens in this process while it waits.
 */
const BUSY_MS = 20_000;

const sleepNow = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * A store that a console, a timer and a typed command have open at the same time. The switch to WAL may itself find the
 * file busy, and until 2026-12-23 it stood before the wait. The wait alone is not enough for it: when two processes make
 * the same new file, SQLite tells one of them at once to come back later, so it does.
 */
export function openStore(path: string): SqlDatabase {
  const db = openDatabase(path);
  const until = Date.now() + BUSY_MS;
  db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return db;
    } catch (e) {
      if (sqliteCode(e) !== BUSY || Date.now() > until) {
        db.close();
        throw e;
      }
      sleepNow(10 + Math.random() * 20);
    }
  }
}
