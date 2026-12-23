// A store is copied while others write to it, and gets the rows of another one while others have it open (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Spool, SqliteJournal, copyStore, openDatabase, replaceRows } from "../src/index.js";

const line = (runId: string) => ({ runId, cell: "a", step: "s", executor: "code", ms: 1, outputHash: "" }) as const;

test("a copy has everything that was written, also what is not in the main file yet, and its version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new SqliteJournal(join(dir, "events.sqlite"));
  journal.append(line("r1"));
  copyStore(join(dir, "events.sqlite"), join(dir, "copy.sqlite"));
  journal.append(line("r2"));
  const copy = openDatabase(join(dir, "copy.sqlite"));
  assert.deepEqual({ ...(copy.prepare("SELECT COUNT(*) AS n FROM events").get() as object) }, { n: 1 });
  assert.equal((copy.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  copy.close();
  journal.close();
});

test("whoever has the store open sees the new rows at once, writes on after them, and closes it without harm", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [here, there] = [join(dir, "here.sqlite"), join(dir, "there.sqlite")];
  const other = new Spool(there);
  for (const k of ["a", "b", "c"]) other.enqueue("w", { idemKey: k, type: "t", body: k });
  other.close();
  const open = new Spool(here);
  open.enqueue("w", { idemKey: "mine", type: "t", body: "mine" });
  replaceRows(here, there);
  assert.deepEqual(open.owed().map((m) => m.body), ["a", "b", "c"]);
  open.enqueue("w", { idemKey: "d", type: "t", body: "d" });
  assert.equal(open.owed().at(-1)!.seq, 4, "the numbers go on where the other store ended");
  open.close();
  const again = new Spool(here);
  assert.equal(again.owed().length, 4);
  again.close();
});
