import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.js";
import { fixedClock } from "../src/clock.js";

function fresh(limitUsd = 1) {
  const dir = mkdtempSync(join(tmpdir(), "sc3-ledger-"));
  const clock = fixedClock();
  const ledger = new Ledger(join(dir, "state", "out", "budget.sqlite"), { limitUsd, clock });
  return { ledger, clock, dir, cleanup: () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// The same scar the spool had, found the same way: the ledger is constructed before the boot gate
// creates out/, and the first run of the first cell the organism ever forged died right here.
test("the ledger creates its own directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-ledger-fresh-"));
  const path = join(dir, "a", "b", "budget.sqlite");
  const l = new Ledger(path);
  assert.equal(existsSync(path), true);
  l.close();
  rmSync(dir, { recursive: true, force: true });
});

test("authorize refusing IS the brake — there is no overdraft", () => {
  const { ledger, cleanup } = fresh(0.1);
  assert.ok(ledger.authorize("cell-a", 0.09));
  assert.equal(ledger.authorize("cell-b", 0.05), null, "the pool cannot cover it, so the answer is no");
  cleanup();
});

test("two owners cannot promise the same euro", () => {
  const { ledger, cleanup } = fresh(1);
  assert.ok(ledger.authorize("a", 0.6));
  assert.equal(ledger.authorize("b", 0.6), null);
  assert.ok(ledger.remaining() < 0.5);
  cleanup();
});

test("capture frees the difference between the cap and what it really cost", () => {
  const { ledger, cleanup } = fresh(1);
  const hold = ledger.authorize("a", 0.5)!;
  ledger.capture(hold.holdId, 0.02);
  assert.equal(ledger.spent(), 0.02);
  assert.ok(Math.abs(ledger.remaining() - 0.98) < 1e-9, "the unused 0.48 came back");
  cleanup();
});

// This is invariant 9's teeth. A $2.95 run once looked like $2.00 in the record because the adapter
// wrote back min(cost, cap) — so the curve we sell the product on was flattering us by 30%.
test("an overrun is RECORDED honestly before it is shouted about", () => {
  const { ledger, cleanup } = fresh(1);
  const hold = ledger.authorize("a", 0.10)!;
  assert.throws(() => ledger.capture(hold.holdId, 0.35), /exceeded cap/);
  assert.equal(ledger.spent(), 0.35, "spent() must never flatter us");
  cleanup();
});

test("a holder that died mid-call returns its promise to the pool", () => {
  const { ledger, clock, cleanup } = fresh(1);
  ledger.authorize("dying-cell", 0.9, 1000);
  assert.equal(ledger.authorize("other", 0.5), null);
  clock.advance(1001);
  assert.ok(ledger.authorize("other", 0.5), "the dead promise expired");
  cleanup();
});

// A hold expires so that a promise made by a dead holder comes back. That expiry is a wall-clock
// instant, so one NTP step backwards used to mean it never arrived: the euro stayed promised to a
// process that no longer exists, and authorize() refused work the organism could afford.
test("a clock yanked BACKWARDS does not strand a dead holder's promise", () => {
  const { ledger, clock, cleanup } = fresh(1);
  ledger.authorize("dying-cell", 0.9, 1000);
  assert.equal(ledger.authorize("other", 0.5), null, "the euro is promised");

  clock.advance(-3_600_000); // NTP steps an hour into the past
  assert.equal(ledger.authorize("other", 0.5), null, "the jump must not shorten the promise either");
  clock.advance(1001);
  assert.ok(ledger.authorize("other", 0.5), "the promise expired on the schedule it was written with");
  cleanup();
});

test("a released hold never counted as spent", () => {
  const { ledger, cleanup } = fresh(1);
  const hold = ledger.authorize("a", 0.5)!;
  ledger.release(hold.holdId);
  assert.equal(ledger.spent(), 0);
  assert.equal(ledger.remaining(), 1);
  cleanup();
});

test("capturing twice is refused — a hold settles once", () => {
  const { ledger, cleanup } = fresh(1);
  const hold = ledger.authorize("a", 0.5)!;
  ledger.capture(hold.holdId, 0.1);
  assert.throws(() => ledger.capture(hold.holdId, 0.1), /cannot capture/);
  cleanup();
});

test("a non-positive cap is a programming error, not a free call", () => {
  const { ledger, cleanup } = fresh(1);
  assert.throws(() => ledger.authorize("a", 0), /positive/);
  cleanup();
});

test("a default limit is for a new store: opening an old one without a limit does not change it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-ledger-default-"));
  const path = join(dir, "budget.sqlite");
  const open = (opts: { limitUsd?: number; defaultLimitUsd?: number }): number => {
    const ledger = new Ledger(path, opts);
    const limit = ledger.limit();
    ledger.close();
    return limit;
  };
  assert.equal(open({ defaultLimitUsd: 5 }), 5, "a new store takes the default");
  assert.equal(open({ limitUsd: 1 }), 1);
  assert.equal(open({ defaultLimitUsd: 5 }), 1, "the owner's one dollar stays");
  assert.throws(() => open({ limitUsd: Number("5 eur") }), /STEM_CELL_BUDGET/);
  rmSync(dir, { recursive: true, force: true });
});
