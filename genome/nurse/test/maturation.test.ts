// The two gates that stand between "this step looks stable" and "stop paying the model for it".
//
// They moved here from cell/src/maturation.ts on 2026-08-02. The test moved with them unchanged in
// substance — what changed is the shape of the input: these functions are handed DATA now, because a
// cell may not reach for the journal (invariant 7). The evidence arrives inside the `organism`
// observation, measured by layer 2 and judged here.
import test from "node:test";
import assert from "node:assert/strict";
import { timeToWrite, type CodeStanding, paybackGate, promotionReady } from "../steps/maturation.js";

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

// The owner's rule (2026-12-23): not after so many runs, but when the codability has moved by a lot, and with ten runs
// or twenty dollars since the last time.
const RULE = { rewriteAt: 0.2, rewriteRuns: 10, rewriteUsd: 20, moreExamples: 2 };
const standing = (o: Partial<CodeStanding>): CodeStanding => ({ version: 1, state: "trying", tried: "2026-12-01T00:00:00.000Z", was: 0.9, now: 0.9, from: 40, examples: 45, runs: 30, usd: 3, ...o });

test("code is written anew when its share of right answers has moved by a lot, down or up", () => {
  assert.equal(timeToWrite(standing({}), RULE), undefined);
  assert.match(timeToWrite(standing({ now: 0.7 }), RULE)!, /gives 70% of the model's answers, and it was 90%; 30 run\(s\) and \$3\.00 since the last try/);
  assert.match(timeToWrite(standing({ was: 0.4, now: 0.6 }), RULE)!, /60%.*40%/);
  assert.equal(timeToWrite(standing({ now: 0.75 }), RULE), undefined, "fifteen points are not twenty");
  assert.equal(timeToWrite(standing({ was: 0.4, now: 1 }), RULE), undefined, "nothing is left to win");
});

test("no sooner than ten runs or twenty dollars after the last time, whichever comes first", () => {
  assert.equal(timeToWrite(standing({ now: 0.1, runs: 9, usd: 19 }), RULE), undefined);
  assert.ok(timeToWrite(standing({ now: 0.1, runs: 10, usd: 0 }), RULE));
  assert.ok(timeToWrite(standing({ now: 0.1, runs: 4, usd: 20 }), RULE));
});

test("a step nobody has written code for is due as soon as there is enough, and one that the owner refused never is", () => {
  const { tried: _, was: _w, now: _n, from: _f, ...never } = standing({});
  assert.match(timeToWrite({ ...never, version: 0 }, RULE)!, /has answered 30 time\(s\) for \$3\.00, and nobody has written code/);
  assert.equal(timeToWrite({ ...never, runs: 3 }, RULE), undefined);
  assert.equal(timeToWrite(standing({ state: "off", now: 0 }), RULE), undefined);
});

test("twice as many answers to write from are a reason too, for code that does not give them all", () => {
  assert.match(timeToWrite(standing({ from: 12, examples: 24 }), RULE)!, /24 answers are kept to write from, and at the last try it was 12/);
  assert.equal(timeToWrite(standing({ from: 12, examples: 24, now: 1 }), RULE), undefined);
  const { moreExamples: _, ...without } = RULE;
  assert.equal(timeToWrite(standing({ from: 12, examples: 24 }), without), undefined);
});
