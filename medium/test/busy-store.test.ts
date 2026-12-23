// A console, a timer and a typed command open the same stores, now and then at the very same moment. Whoever comes second
// waits. Until 2026-12-23 it was told to wait one line too late, and a command in fifty ended with "database is locked".
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, Spool, SqliteJournal, SqliteProgress } from "../src/index.js";

/** Another process that is making this very file, and needs a moment for it. */
const MAKER = `
const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
db.exec("BEGIN EXCLUSIVE; CREATE TABLE somebody (x)");
console.log("busy");
setTimeout(() => db.exec("COMMIT"), 400);
`;

const STORES = {
  queue: (path: string) => new Spool(path),
  journal: (path: string) => new SqliteJournal(path),
  budget: (path: string) => new Ledger(path, { defaultLimitUsd: 5 }),
  progress: (path: string) => new SqliteProgress(path),
};

for (const [name, open] of Object.entries(STORES)) {
  test(`the ${name} waits while another process is at the same file`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "busy-"));
    const path = join(dir, "store.sqlite");
    const maker = spawn(process.execPath, ["-e", MAKER, path], { stdio: ["ignore", "pipe", "inherit"] });
    await once(maker.stdout, "data");
    const store = open(path);
    store.close();
    assert.ok(true, "it was opened, and not refused");
    if (maker.exitCode === null) await once(maker, "exit");
    rmSync(dir, { recursive: true, force: true });
  });
}
