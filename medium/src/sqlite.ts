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
