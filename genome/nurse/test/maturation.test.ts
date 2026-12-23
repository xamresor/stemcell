// The two gates that stand between "this step looks stable" and "stop paying the model for it".
//
// They moved here from cell/src/maturation.ts on 2026-08-02. The test moved with them unchanged in
// substance — what changed is the shape of the input: these functions are handed DATA now, because a
// cell may not reach for the journal (invariant 7). The evidence arrives inside the `organism`
// observation, measured by layer 2 and judged here.
import test from "node:test";
import assert from "node:assert/strict";
import { paybackGate, promotionReady } from "../steps/maturation.js";

test("a full window in which everything agreed is the only thing that is ready", () => {
  const v = promotionReady({ judged: 10, matched: 10 }, 10);
  assert.equal(v.ready, true);
  assert.match(v.reason, /clean window: 10\/10/);
});

// The episode law: absence of evidence is never a verdict. This is the assertion that stops a step
// with two lucky comparisons from being promoted.
test("insufficient evidence is not a yes", () => {
  const v = promotionReady({ judged: 4, matched: 4 }, 10);
  assert.equal(v.ready, false);
  assert.match(v.reason, /insufficient evidence: 4\/10/);
});

test("no evidence at all is not a yes either, and does not throw", () => {
  const v = promotionReady(undefined, 10);
  assert.equal(v.ready, false);
  assert.equal(v.judged, 0);
  assert.match(v.reason, /insufficient evidence: 0\/10/);
});

test("one mismatch loses the whole window — a step that is nearly reproducible is not reproducible", () => {
  const v = promotionReady({ judged: 10, matched: 9 }, 10);
  assert.equal(v.ready, false);
  assert.match(v.reason, /window not clean: 1 mismatch/);
});

test("how much agreement is enough is a parameter too, and all of it unless somebody says less", () => {
  assert.equal(promotionReady({ judged: 100, matched: 95 }, 100, 0.95).ready, true);
  assert.equal(promotionReady({ judged: 100, matched: 94 }, 100, 0.95).ready, false);
  assert.match(promotionReady({ judged: 100, matched: 95 }, 100, 0.95).reason, /95\/100 matched/);
});

test("the window is a parameter, so a deployment that wants more evidence just asks for more", () => {
  assert.equal(promotionReady({ judged: 10, matched: 10 }, 20).ready, false);
  assert.equal(promotionReady({ judged: 3, matched: 3 }, 3).ready, true);
});

test("payback: crystallization is an investment, not a reflex", () => {
  const worth = paybackGate({ aiCostPerRunUsd: 0.5, runsPerMonth: 100, buildCostUsd: 120, horizonMonths: 3 });
  assert.equal(worth.worth, true);
  assert.equal(worth.savedUsd, 150);
  assert.match(worth.reason, /worth it/);

  const not = paybackGate({ aiCostPerRunUsd: 0.01, runsPerMonth: 5, buildCostUsd: 500, horizonMonths: 3 });
  assert.equal(not.worth, false);
  assert.match(not.reason, /not yet/);
});

test("the horizon is a parameter too: the same step pays back over a year and not over a month", () => {
  // $0.10 a run × 100 runs a month = $10/month against a $60 build
  const input = { aiCostPerRunUsd: 0.1, runsPerMonth: 100, buildCostUsd: 60 };
  assert.equal(paybackGate({ ...input, horizonMonths: 1 }).worth, false, "$10 does not cover $60");
  assert.equal(paybackGate({ ...input, horizonMonths: 12 }).worth, true, "$120 does");
});
