// One suite, run against the file and against memory: the layer above must not be able to tell them apart.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedClock } from "../src/clock.js";
import { MemoryProgress, SqliteProgress } from "../src/progress.js";
import type { ProgressPort } from "../src/ports.js";

const DAY = 86_400_000;

for (const kind of ["memory", "sqlite"] as const) {
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "sc3-progress-"));
    const clock = fixedClock();
    const path = join(dir, "out", "progress.sqlite");
    const p: ProgressPort = kind === "memory" ? new MemoryProgress(clock) : new SqliteProgress(path, clock);
    return { p, clock, path, cleanup: () => { p.close(); rmSync(dir, { recursive: true, force: true }); } };
  };

  test(`${kind}: what a message has done is kept step by step, and belongs to that message of that cell`, () => {
    const { p, clock, cleanup } = fresh();
    p.write("a", "k", "one", "1");
    clock.advance(5);
    p.write("a", "k", "two", "2");
    p.write("b", "k", "one", "of another cell");
    p.write("a", "k", "one", "1 again");
    assert.deepEqual(p.read("a", "k").sort((x, y) => (x.step < y.step ? -1 : 1)).map((e) => [e.step, e.body]), [["one", "1 again"], ["two", "2"]]);
    assert.equal(p.read("a", "k").find((e) => e.step === "one")!.at, clock.now(), "a later write is newer");
    assert.deepEqual(p.read("a", "another"), []);
    cleanup();
  });

  test(`${kind}: only the first one may add, so two copies cannot both believe they are the one that acts`, () => {
    const { p, cleanup } = fresh();
    assert.equal(p.add("a", "k", "send", "mine"), true);
    assert.equal(p.add("a", "k", "send", "theirs"), false);
    assert.equal(p.read("a", "k")[0]!.body, "mine");
    cleanup();
  });

  test(`${kind}: forgetting all of a message, or only some of its steps`, () => {
    const { p, cleanup } = fresh();
    for (const s of ["one", "two", "three"]) p.write("a", "k", s, s);
    p.remove("a", "k", ["one", "three"]);
    assert.deepEqual(p.read("a", "k").map((e) => e.step), ["two"]);
    p.write("a", "other", "one", "1");
    p.remove("a", "k");
    assert.deepEqual(p.read("a", "k"), []);
    assert.equal(p.read("a", "other").length, 1);
    cleanup();
  });

  test(`${kind}: what nobody came back for is forgotten by age`, () => {
    const { p, clock, cleanup } = fresh();
    p.write("a", "old", "one", "1");
    clock.advance(10 * DAY);
    p.write("a", "new", "one", "1");
    assert.equal(p.prune(clock.now() - DAY), 1);
    assert.deepEqual([p.read("a", "old").length, p.read("a", "new").length], [0, 1]);
    cleanup();
  });
}

test("sqlite: another process sees it, and opening the store drops what is older than three months", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-progress-"));
  const clock = fixedClock();
  const path = join(dir, "out", "progress.sqlite");
  const first = new SqliteProgress(path, clock);
  first.write("a", "k", "one", "1");
  const second = new SqliteProgress(path, clock);
  assert.equal(second.read("a", "k").length, 1);
  assert.equal(second.add("a", "k", "one", "x"), false);
  second.close();
  first.close();
  clock.advance(91 * DAY);
  const later = new SqliteProgress(path, clock);
  assert.deepEqual(later.read("a", "k"), []);
  later.close();
  rmSync(dir, { recursive: true, force: true });
});
