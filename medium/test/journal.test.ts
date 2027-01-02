// One contract, three implementations. The suite runs identically against the file journal, the memory
// one and the SQLite one — which is the only honest way to claim the layer above cannot tell them apart.
//
// It did not exist before the SQLite journal did, and writing it found the thing that always hides in an
// untested port: two implementations disagreeing about ordering under `limit`.
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fixedClock } from "../src/clock.js";
import { FileJournal, MemoryJournal } from "../src/journal.js";
import { SqliteJournal } from "../src/sqlite-journal.js";
import type { JournalPort } from "../src/ports.js";

const root = mkdtempSync(join(tmpdir(), "sc3-journal-"));
let n = 0;

const implementations: { label: string; make: (clock: ReturnType<typeof fixedClock>) => JournalPort }[] = [
  { label: "file journal", make: (clock) => new FileJournal(join(root, `j${n++}.jsonl`), clock) },
  { label: "memory journal", make: (clock) => new MemoryJournal(clock) },
  { label: "sqlite journal", make: (clock) => new SqliteJournal(join(root, `j${n++}.sqlite`), clock) },
];

for (const { label, make } of implementations) {
  const setup = () => {
    const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
    const journal = make(clock);
    return { clock, journal };
  };
  const event = (cell: string, step: string, status: "ok" | "failed" | "needs_human" = "ok") => ({
    runId: `${cell}:${step}`,
    cell,
    step,
    executor: "code",
    ms: 1,
    outputHash: "h",
    status,
  });

  test(`${label}: what goes in comes out, in the order it happened, stamped`, () => {
    const { clock, journal } = setup();
    journal.append(event("a", "one"));
    clock.advance(1000);
    journal.append(event("b", "two"));
    const all = journal.read();
    assert.deepEqual(
      all.map((e) => e.step),
      ["one", "two"],
      "oldest first: a projection reading a run's steps depends on this",
    );
    assert.equal(all[0]!.ts, "2026-08-02T06:00:00.000Z");
    assert.equal(all[1]!.ts, "2026-08-02T06:00:01.000Z");
    assert.equal(all[0]!.cell, "a");
  });

  test(`${label}: diagnostics share the store and stay out of read()`, () => {
    const { journal } = setup();
    journal.append(event("a", "one"));
    journal.appendDtc({ kind: "dtc", code: "S0-needs-human", cell: "a", step: "one" });
    assert.equal(journal.read().length, 1, "a trouble code is not a step event");
    assert.equal(journal.readRaw().length, 2, "but it is in the same order of events");
    assert.equal(journal.readRaw().filter((e) => e.kind === "dtc").length, 1);
  });

  test(`${label}: filtering by cell and step`, () => {
    const { journal } = setup();
    journal.append(event("a", "one"));
    journal.append(event("a", "two"));
    journal.append(event("b", "one"));
    assert.equal(journal.read({ cell: "a" }).length, 2);
    assert.equal(journal.read({ step: "one" }).length, 2);
    assert.equal(journal.read({ cell: "a", step: "one" }).length, 1);
    assert.equal(journal.read({ cell: "nobody" }).length, 0);
  });

  test(`${label}: since and limit — the tail, in order`, () => {
    const { clock, journal } = setup();
    for (let i = 0; i < 10; i++) {
      journal.append(event("a", `s${i}`));
      clock.advance(60_000);
    }
    const cut = "2026-08-02T06:05:00.000Z"; // five minutes in: events s5..s9
    assert.deepEqual(
      journal.read({ since: cut }).map((e) => e.step),
      ["s5", "s6", "s7", "s8", "s9"],
    );
    // the LAST three, oldest first. An implementation returning the FIRST three, or the last three
    // reversed, would silently invert every stability measurement built on it.
    assert.deepEqual(
      journal.read({ limit: 3 }).map((e) => e.step),
      ["s7", "s8", "s9"],
    );
    assert.deepEqual(
      journal.read({ cell: "a", since: cut, limit: 2 }).map((e) => e.step),
      ["s8", "s9"],
    );
    assert.equal(journal.read({ limit: 0 }).length, 0);
  });

  test(`${label}: an empty journal is empty, not a crash`, () => {
    const { journal } = setup();
    assert.deepEqual(journal.read(), []);
    assert.deepEqual(journal.readRaw(), []);
    assert.deepEqual(journal.read({ cell: "a", since: "2026-01-01T00:00:00.000Z", limit: 5 }), []);
  });
}

test("the file journal passes a cut line over too: that is what a power cut leaves at its end", () => {
  const path = join(root, "cut.jsonl");
  const file = new FileJournal(path, fixedClock(0));
  file.append({ runId: "r1", cell: "a", step: "s", executor: "code", ms: 1, outputHash: "h", status: "ok" });
  appendFileSync(path, '{"ts":"1970-01-01T00:00:00.000Z","runId":"r2","ce');
  assert.deepEqual(file.read().map((e) => e.runId), ["r1"]);
});

test("the sqlite journal takes over from a file journal without losing the past", () => {
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const file = new FileJournal(join(root, "handover.jsonl"), clock);
  file.append({ runId: "r1", cell: "a", step: "one", executor: "code", ms: 1, outputHash: "h", status: "ok" });
  clock.advance(1000);
  file.appendDtc({ kind: "dtc", code: "S0-needs-human", cell: "a", step: "one" });

  const db = new SqliteJournal(join(root, "handover.sqlite"), clock);
  assert.equal(db.importFrom(file.readRaw()), 2, "history is not something an upgrade may quietly drop");
  assert.equal(db.read().length, 1);
  assert.equal(db.readRaw().length, 2);
  assert.equal(db.read()[0]!.ts, "2026-08-02T06:00:00.000Z", "the original timestamps, not the import's");
  // idempotent: a second start must not double the corpus every stability number is computed from
  assert.equal(db.importFrom(file.readRaw()), 0);
  assert.equal(db.count(), 2);
  db.close();
});

test("the indexed journal answers the recent past without reading all of it", () => {
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const db = new SqliteJournal(join(root, "big.sqlite"), clock);
  const cells = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
  for (let i = 0; i < 20_000; i++) {
    db.append({ runId: `r${i}`, cell: cells[i % cells.length]!, step: "s", executor: "code", ms: 1, outputHash: "h", status: "ok" });
    clock.advance(1000);
  }
  // the shape the organism view uses: one cell's recent tail, twelve times over
  const t0 = Date.now();
  for (const cell of cells) db.read({ cell, limit: 50 });
  const ms = Date.now() - t0;
  assert.ok(ms < 250, `twelve tail reads over 20k events took ${ms} ms — the file journal took over a second`);
  assert.equal(db.read({ cell: "a", limit: 50 }).length, 50);
  db.close();
});

test("a line that is no JSON is passed over, and the rest is read", () => {
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const path = join(root, "broken.sqlite");
  const db = new SqliteJournal(path, clock);
  for (const runId of ["r1", "r2", "r3"]) db.append({ runId, cell: "a", step: "s", executor: "code", ms: 1, outputHash: "h", status: "ok" });
  const hand = new DatabaseSync(path);
  hand.prepare("UPDATE events SET body = '{\"runId\":' WHERE body LIKE '%r2%'").run();
  hand.close();
  assert.deepEqual(db.read({ cell: "a" }).map((e) => e.runId), ["r1", "r3"]);
  assert.deepEqual(db.read({ cell: "a", holds: JSON.stringify("r3") }).map((e) => e.runId), ["r3"], "and only the lines that hold a word, when asked so");
  db.close();
});

test.after(() => rmSync(root, { recursive: true, force: true }));
