// What an unfinished message has already got done, step by step.
//
// WHY (2026-12-23, the idea is AgentRun's journal of calls). A process that died after the model had answered left
// nothing behind: whoever took the message over asked the model again and paid again, and repeated an action that had
// already happened. Measured on this engine: killed after "act", then taken over — asked twice, acted twice.
//
// The medium only keeps bodies under (cell, message, step). What they mean, and whether one may still be used, is the
// layer above's business (cell/src/progress.ts). A store of its own, not a table on the bus: a release that does not
// know it leaves the file alone, so going back needs nothing.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { realClock } from "./clock.js";
import { PROGRESS_LADDER, migrate } from "./migrate.js";
import type { ClockPort, KeptStep, ProgressPort } from "./ports.js";
import { openDatabase, type SqlDatabase } from "./sqlite.js";

/** A message is settled long before this. What is left is from a process that died between settling and forgetting. */
const FORGET_MS = 90 * 24 * 60 * 60 * 1000;

export class SqliteProgress implements ProgressPort {
  private readonly db: SqlDatabase;

  constructor(
    path: string,
    private readonly clock: ClockPort = realClock,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`);
    migrate(this.db, PROGRESS_LADDER, { label: "progress" });
    this.prune(clock.now() - FORGET_MS);
  }

  read(cell: string, key: string): KeptStep[] {
    return this.db.prepare(`SELECT step, body, at FROM progress WHERE cell = ? AND key = ?`).all(cell, key) as KeptStep[];
  }

  write(cell: string, key: string, step: string, body: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO progress (cell, key, step, body, at) VALUES (?, ?, ?, ?, ?)`).run(cell, key, step, body, this.clock.now());
  }

  add(cell: string, key: string, step: string, body: string): boolean {
    const res = this.db.prepare(`INSERT OR IGNORE INTO progress (cell, key, step, body, at) VALUES (?, ?, ?, ?, ?)`).run(cell, key, step, body, this.clock.now());
    return Number(res.changes) > 0;
  }

  remove(cell: string, key: string, steps?: string[]): void {
    if (!steps) this.db.prepare(`DELETE FROM progress WHERE cell = ? AND key = ?`).run(cell, key);
    else for (const s of steps) this.db.prepare(`DELETE FROM progress WHERE cell = ? AND key = ? AND step = ?`).run(cell, key, s);
  }

  prune(cutoffMs: number): number {
    return Number(this.db.prepare(`DELETE FROM progress WHERE at < ?`).run(cutoffMs).changes);
  }

  close(): void {
    this.db.close();
  }
}

/** The same, in this process only: a test, or a cell that runs with no files at all. */
export class MemoryProgress implements ProgressPort {
  private readonly rows = new Map<string, KeptStep & { cell: string; key: string }>();
  constructor(private readonly clock: ClockPort = realClock) {}

  private id = (cell: string, key: string, step: string): string => JSON.stringify([cell, key, step]);

  read(cell: string, key: string): KeptStep[] {
    return [...this.rows.values()].filter((r) => r.cell === cell && r.key === key).map(({ step, body, at }) => ({ step, body, at }));
  }

  write(cell: string, key: string, step: string, body: string): void {
    this.rows.set(this.id(cell, key, step), { cell, key, step, body, at: this.clock.now() });
  }

  add(cell: string, key: string, step: string, body: string): boolean {
    if (this.rows.has(this.id(cell, key, step))) return false;
    this.write(cell, key, step, body);
    return true;
  }

  remove(cell: string, key: string, steps?: string[]): void {
    for (const s of steps ?? this.read(cell, key).map((e) => e.step)) this.rows.delete(this.id(cell, key, s));
  }

  prune(cutoffMs: number): number {
    const old = [...this.rows].filter(([, r]) => r.at < cutoffMs);
    for (const [id] of old) this.rows.delete(id);
    return old.length;
  }

  close(): void {}
}
