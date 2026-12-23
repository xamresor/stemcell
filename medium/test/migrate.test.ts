// The ladder, both rails.
//
// Most of these use a TOY ladder rather than the real ones. The real ladders are one rung tall today,
// which would let a broken multi-step walk pass unnoticed until the day it matters — and the day it
// matters is a rollback at 2am. A toy ladder exercises the walk; the real ladders are checked for the
// one thing only they can answer, which is that opening a store twice is not an upgrade.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type SqlDatabase } from "../src/sqlite.js";
import { migrate, schemaVersion, BUS_LADDER, BUDGET_LADDER, EVENTS_LADDER, type Migration } from "../src/migrate.js";
import { Spool } from "../src/spool.js";
import { Ledger } from "../src/ledger.js";
import { SqliteJournal } from "../src/sqlite-journal.js";

function freshDb(): { db: SqlDatabase; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "sc3-migrate-"));
  const db = openDatabase(join(dir, "s.sqlite"));
  return { db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const TOY: Migration[] = [
  {
    version: 1,
    up: (db) => db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)`),
    down: (db) => db.exec(`DROP TABLE t`),
  },
  {
    version: 2,
    up: (db) => db.exec(`ALTER TABLE t ADD COLUMN b TEXT`),
    // SQLite can drop a column since 3.35, and if it could not, the down would be the twelve-step
    // rebuild — which is the honest cost of a migration you intend to be able to undo.
    down: (db) => db.exec(`ALTER TABLE t DROP COLUMN b`),
  },
  {
    version: 3,
    up: (db) => db.exec(`CREATE INDEX t_a ON t(a)`),
    down: (db) => db.exec(`DROP INDEX t_a`),
  },
];

const columns = (db: SqlDatabase): string[] => (db.prepare(`PRAGMA table_info(t)`).all() as { name: string }[]).map((c) => c.name);

// Two processes of one new release start at the same moment, and both have read that the store is old (2026-12-23).
test("whoever comes second to a rung finds it done, and neither repeats it nor writes an older number over it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-migrate-"));
  const [first, second] = [openDatabase(join(dir, "s.sqlite")), openDatabase(join(dir, "s.sqlite"))];
  let met = false;
  const late: SqlDatabase = {
    prepare: (sql) => second.prepare(sql),
    close: () => second.close(),
    exec: (sql) => {
      if (sql.startsWith("BEGIN") && !met) {
        met = true;
        migrate(first, TOY);
      }
      second.exec(sql);
    },
  };
  assert.deepEqual(migrate(late, TOY), { from: 0, to: 3, applied: [] });
  assert.deepEqual([columns(first), schemaVersion(first)], [["id", "a", "b"], 3]);
  first.close();
  second.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a new store walks the whole ladder up", () => {
  const { db, cleanup } = freshDb();
  const res = migrate(db, TOY);
  assert.deepEqual(res, { from: 0, to: 3, applied: [1, 2, 3] });
  assert.deepEqual(columns(db), ["id", "a", "b"]);
  cleanup();
});

test("migrating an already-current store does nothing at all", () => {
  const { db, cleanup } = freshDb();
  migrate(db, TOY);
  const res = migrate(db, TOY);
  assert.deepEqual(res, { from: 3, to: 3, applied: [] });
  cleanup();
});

test("a store part-way up climbs only the rungs it is missing", () => {
  const { db, cleanup } = freshDb();
  migrate(db, TOY, { target: 1 });
  assert.equal(schemaVersion(db), 1);
  const res = migrate(db, TOY);
  assert.deepEqual(res.applied, [2, 3], "1 was already done and must not be redone");
  cleanup();
});

// The rail that exists because of the `current` symlink: a red health check puts the previous release
// back within seconds, and that release is older code meeting a newer schema.
test("the ladder walks DOWN, in reverse, one rung at a time", () => {
  const { db, cleanup } = freshDb();
  migrate(db, TOY);
  db.prepare(`INSERT INTO t (a, b) VALUES ('keep', 'drop')`).run();

  const res = migrate(db, TOY, { target: 1 });
  assert.deepEqual(res, { from: 3, to: 1, applied: [2, 1] });
  assert.deepEqual(columns(db), ["id", "a"], "column b is gone");
  assert.equal((db.prepare(`SELECT a FROM t`).get() as { a: string }).a, "keep", "and the rows that were not about b survived");
  cleanup();
});

test("a step that throws leaves the version it actually reached, not a lie", () => {
  const { db, cleanup } = freshDb();
  const broken: Migration[] = [
    TOY[0]!,
    { version: 2, up: () => { throw new Error("boom"); }, down: () => {} },
  ];
  assert.throws(() => migrate(db, broken), /up to 2 failed — boom/);
  assert.equal(schemaVersion(db), 1, "rung 1 is done and says so");
  cleanup();
});

// The refusal. Old code opening a store a newer release wrote must not read a dropped column as NULL
// and carry on — that is a corruption which surfaces days later, in data, far from its cause.
test("older code REFUSES a store from a newer release, and says what to run", () => {
  const { db, cleanup } = freshDb();
  migrate(db, TOY); // "the newer release" gets it to 3
  const olderLadder = [TOY[0]!]; // "the older release" only knows rung 1
  assert.throws(() => migrate(db, olderLadder, { label: "bus" }), (e: Error) => {
    assert.match(e.message, /at schema 3 and this release only knows 1/);
    assert.match(e.message, /--down-to 1/, "the message must name the command that fixes it");
    return true;
  });
  cleanup();
});

test("but an EXPLICIT target lets the newer release step a store down past what it knows", () => {
  const { db, cleanup } = freshDb();
  migrate(db, TOY);
  assert.equal(migrate(db, TOY, { target: 0 }).to, 0);
  cleanup();
});

test("a ladder with a gap is a programming error, caught before it touches anything", () => {
  const { db, cleanup } = freshDb();
  const gapped: Migration[] = [TOY[0]!, { version: 3, up: () => {}, down: () => {} }];
  assert.throws(() => migrate(db, gapped), /must be 1..N with no gaps/);
  assert.equal(schemaVersion(db), 0, "nothing ran");
  cleanup();
});

// What only the real ladders can answer.
test("the real stores land on their ladder's top, and reopening is not an upgrade", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-migrate-real-"));
  const at = (file: string): number => {
    const db = openDatabase(join(dir, "out", file));
    const v = schemaVersion(db);
    db.close();
    return v;
  };

  for (const round of [1, 2]) {
    const bus = new Spool(join(dir, "out", "bus.sqlite"));
    const budget = new Ledger(join(dir, "out", "budget.sqlite"));
    const events = new SqliteJournal(join(dir, "out", "events.sqlite"));
    // a round-two open must find its tables already there and change nothing
    bus.enqueue("worker", { idemKey: `k${round}`, type: "task.demo", body: "{}" });
    budget.setLimit(1);
    events.append({ runId: `r${round}`, cell: "c", step: "s", executor: "code", ms: 1, outputHash: "", status: "ok" });
    bus.close();
    budget.close();
    events.close();

    assert.equal(at("bus.sqlite"), BUS_LADDER.length, `bus, round ${round}`);
    assert.equal(at("budget.sqlite"), BUDGET_LADDER.length, `budget, round ${round}`);
    assert.equal(at("events.sqlite"), EVENTS_LADDER.length, `events, round ${round}`);
  }

  // and the round-one data is still there, which is the actual claim "reopening is not an upgrade"
  const bus = new Spool(join(dir, "out", "bus.sqlite"));
  assert.equal(bus.depth("worker"), 2, "both rounds' messages, none rebuilt away");
  bus.close();
  rmSync(dir, { recursive: true, force: true });
});

test("an older release is still offered what waits for its time", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-migrate-waiting-"));
  const path = join(dir, "bus.sqlite");
  const bus = new Spool(path);
  bus.enqueue("worker", { idemKey: "k", type: "task.demo", body: "{}" }, 60_000);
  bus.close();
  const db = openDatabase(path);
  migrate(db, BUS_LADDER, { target: 1 });
  assert.equal((db.prepare(`SELECT status FROM messages WHERE next_retry_at > 0`).get() as { status: string }).status, "pending");
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// A store deployed before this file existed sits at user_version 0 with its tables already built.
// Adopting version 1 must be a stamp, not a rebuild.
test("a store that predates versioning is adopted, not rebuilt", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-migrate-legacy-"));
  const path = join(dir, "out", "bus.sqlite");

  // exactly what the old constructor did: the tables, and no user_version. (The mkdir is the Spool's
  // job, not openDatabase's — see the scar at the top of spool.ts.)
  mkdirSync(join(dir, "out"), { recursive: true });
  const raw = openDatabase(path);
  BUS_LADDER[0]!.up(raw);
  raw.prepare(`INSERT INTO messages (to_cell, idem_key, type, body, created_at) VALUES ('worker','old','task.demo','{}',0)`).run();
  assert.equal(schemaVersion(raw), 0);
  raw.close();

  const bus = new Spool(path);
  assert.equal(bus.depth("worker"), 1, "the message from before versioning is still owed");
  bus.close();

  const check = openDatabase(path);
  assert.equal(schemaVersion(check), BUS_LADDER.length, "and the store is stamped now");
  check.close();
  rmSync(dir, { recursive: true, force: true });
});
