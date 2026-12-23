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

// Unknown is not zero (2026-12-23, from AgentRun's caps). A call cut by a timeout or a crash was probably paid, and a
// tool that names no price did not say "free". Both used to come back to the pool as if nothing had happened.
test("a call whose price nobody knows keeps its whole cap taken, and spent() does not pretend to know it", () => {
  const { ledger, cleanup } = fresh(1);
  const hold = ledger.authorize("a", 0.4)!;
  ledger.assume(hold.holdId);
  assert.equal(ledger.spent(), 0, "spent() is only what a tool named");
  assert.equal(ledger.assumed(), 0.4);
  assert.ok(Math.abs(ledger.remaining() - 0.6) < 1e-9);
  assert.equal(ledger.authorize("b", 0.7), null, "the counted money is not promised to anybody else");
  cleanup();
});

test("counting works for a hold that expired with its holder, and never for one that was settled", () => {
  const { ledger, clock, cleanup } = fresh(1);
  const dead = ledger.authorize("dead", 0.3, 1000)!;
  clock.advance(1001);
  assert.ok(Math.abs(ledger.remaining() - 1) < 1e-9, "expired: back in the pool");
  ledger.assume(dead.holdId);
  assert.equal(ledger.assumed(), 0.3, "whoever takes the work over says what happened to the money");

  const paid = ledger.authorize("a", 0.2)!;
  ledger.capture(paid.holdId, 0.05);
  ledger.assume(paid.holdId);
  const never = ledger.authorize("a", 0.2)!;
  ledger.release(never.holdId);
  ledger.assume(never.holdId);
  assert.equal(ledger.assumed(), 0.3, "a known price and a call that never happened stay what they are");
  assert.equal(ledger.spent(), 0.05);
  cleanup();
});

test("whoever takes work over can ask for the holds its predecessor left, and gets only those", () => {
  const { ledger, clock, cleanup } = fresh(10);
  const old = ledger.authorize("cell:think:k", 0.1, 1000)!;
  clock.advance(5000);
  const live = ledger.authorize("cell:think:k", 0.1)!;
  ledger.authorize("cell:think:another", 0.1);
  ledger.capture(ledger.authorize("cell:think:k", 0.1)!.holdId, 0.05);
  assert.deepEqual(ledger.unsettled("cell:think:k").sort(), [old.holdId, live.holdId].sort());
  cleanup();
});

// A model call may be allowed more than the hold's fifteen minutes. Its price used to be refused as "expired": the
// money was gone, nothing was written down, and the paid answer was thrown away with the error.
test("a price that arrives after the hold expired is still written down", () => {
  const { ledger, clock, cleanup } = fresh(1);
  const slow = ledger.authorize("slow", 0.5, 1000)!;
  clock.advance(5000);
  assert.ok(ledger.remaining() > 0.99);
  ledger.capture(slow.holdId, 0.2);
  assert.equal(ledger.spent(), 0.2);
  cleanup();
});

// `budget_usd_per_day` stood in the shipped config and no code read it (found 2026-12-23).
test("a day's limit stops the day, and the money comes back by itself as the day passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-ledger-day-"));
  const clock = fixedClock();
  const ledger = new Ledger(join(dir, "budget.sqlite"), { limitUsd: 100, dayLimitUsd: 1, clock });
  const pay = (usd: number): void => ledger.capture(ledger.authorize("a", usd)!.holdId, usd);
  pay(0.6);
  clock.advance(3_600_000);
  ledger.assume(ledger.authorize("a", 0.3)!.holdId);
  assert.ok(Math.abs(ledger.remaining() - 0.1) < 1e-9, "the smaller of the two limits is what is left");
  assert.equal(ledger.authorize("a", 0.2), null);
  assert.match(ledger.whyNot(0.2)!, /24 hours.*\$1 a day.*budget_usd_per_day/s);
  clock.advance(23 * 3_600_000 + 1);
  assert.ok(ledger.authorize("a", 0.6), "the first payment is more than a day old");
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a refusal names the least limit that would let the call through, and it is enough", () => {
  const { ledger, cleanup } = fresh(0.3);
  ledger.capture(ledger.authorize("a", 0.1)!.holdId, 0.1);
  ledger.assume(ledger.authorize("a", 0.1)!.holdId);
  const why = ledger.whyNot(0.15)!;
  assert.match(why, /\$0\.10 spent/);
  assert.match(why, /\$0\.10 counted for calls whose price is not known/);
  const least = Number(/STEM_CELL_BUDGET must be at least ([\d.]+)/.exec(why)![1]);
  assert.equal(least, 0.35);
  ledger.setLimit(least);
  assert.equal(ledger.whyNot(0.15), undefined);
  assert.ok(ledger.authorize("a", 0.15), "the number it named really is enough");
  cleanup();
});
