// The two gates that stand between "this step looks stable" and "stop paying the model for it".
//
// They moved here from cell/src/maturation.ts on 2026-08-02. The test moved with them unchanged in
// substance — what changed is the shape of the input: these functions are handed DATA now, because a
// cell may not reach for the journal (invariant 7). The evidence arrives inside the `organism`
// observation, measured by layer 2 and judged here.
import test from "node:test";
import assert from "node:assert/strict";
import { timeToWrite, type CodeStanding, paybackGate, promotionReady } from "../steps/maturation.js";

const ALL_OF_TEN = { goal: 100, sample: 10 };

test("a full sample that reaches the goal is the only thing that is ready", () => {
  const v = promotionReady({ judged: 10, matched: 10 }, ALL_OF_TEN);
  assert.equal(v.ready, true);
  assert.match(v.reason, /10\/10 matched, and the goal is 100%/);
});

// The episode law: absence of evidence is never a verdict. This is the assertion that stops a step
// with two lucky comparisons from being promoted.
test("insufficient evidence is not a yes", () => {
  const v = promotionReady({ judged: 4, matched: 4 }, ALL_OF_TEN);
  assert.equal(v.ready, false);
  assert.match(v.reason, /insufficient evidence: 4\/10/);
});

test("no evidence at all is not a yes either, and does not throw", () => {
  const v = promotionReady(undefined, ALL_OF_TEN);
  assert.equal(v.ready, false);
  assert.equal(v.judged, 0);
  assert.match(v.reason, /insufficient evidence: 0\/10/);
});

test("the goal is the owner's: at 95 of the last 50 two mistakes are forgiven and three are not, and at a hundred none is", () => {
  const ready = (matched: number, goal: number) => promotionReady({ judged: 50, matched }, { goal, sample: 50 }).ready;
  assert.deepEqual([ready(48, 95), ready(47, 95), ready(49, 100), ready(50, 100)], [true, false, false, true]);
});

test("code that has lost an answer which must not get lost is not ready, however often it was right", () => {
  const v = promotionReady({ judged: 50, matched: 49, lost: 1 }, { goal: 95, sample: 50 });
  assert.equal(v.ready, false);
  assert.match(v.reason, /49\/50 matched, and the goal is 95%, but 1 of the others must not get lost/);
});

test("who wants more evidence just asks for a larger sample", () => {
  assert.equal(promotionReady({ judged: 10, matched: 10 }, { goal: 95, sample: 20 }).ready, false);
  assert.equal(promotionReady({ judged: 3, matched: 3 }, { goal: 95, sample: 3 }).ready, true);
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

// The owner's rule (2026-12-23): after every twenty answers of the model the code is written anew, until it gives them all.
// Tries that bring nothing are counted by the engine, and so many of them in a row mean that nobody tries any more.
const RULE = { rewriteAt: 0.2, rewriteUsd: 20 };
const GOAL = { goal: 95, sample: 50, every: 20 };
const standing = (o: Partial<CodeStanding>): CodeStanding => ({ goal: GOAL, checked: { judged: 20, matched: 20 }, version: 1, state: "trying", tried: "2026-12-01T00:00:00.000Z", now: 0.6, nowOf: 50, was: 0.6, wasOf: 50, runs: 20, usd: 3, examples: 45, ...o });
const due = (o: Partial<CodeStanding>, rule = RULE): boolean => timeToWrite(standing(o), rule) !== undefined;

test("after every twenty answers of the model the code is written anew, as long as it does not give them all", () => {
  assert.deepEqual([due({ runs: 19 }), due({ runs: 20 })], [false, true]);
  assert.equal(timeToWrite(standing({}), RULE), "its code gives 60% of the model's answers, and the goal is 95%; 20 answer(s) of the model for $3.00 since the last try");
  assert.equal(due({ now: 0.96, covered: true }), false, "what is covered is left alone");
  assert.equal(due({ state: "on", runs: 20 }), true, "it answers what it is sure of, and that is not all");
  const { now: _n, nowOf: _o, was: _w, wasOf: _f, ...none } = standing({ version: 0 });
  assert.match(timeToWrite(none, RULE)!, /^there is no code for it yet, and the goal is 95%; 20 answer/);
});

test("how many answers that takes is the owner's word, and twenty dollars are enough as well", () => {
  assert.deepEqual([due({ runs: 5, goal: { ...GOAL, every: 5 } }), due({ runs: 99, goal: { ...GOAL, every: 100 } })], [true, false]);
  assert.deepEqual([due({ runs: 4, usd: 19.9 }), due({ runs: 4, usd: 20 })], [false, true]);
});

test("a step nobody has written code for is due as soon as there are answers enough; one that the owner refused never is", () => {
  const { tried: _t, now: _n, nowOf: _o, was: _w, wasOf: _f, ...never } = standing({ version: 0 });
  assert.match(timeToWrite(never, RULE)!, /has answered 20 time\(s\) for \$3\.00, and nobody has written code/);
  assert.equal(timeToWrite({ ...never, runs: 19 }, RULE), undefined);
  assert.equal(timeToWrite({ ...never, now: 0.97, nowOf: 50, covered: true }, RULE), undefined, "the draft that came with its worker gives them all");
  assert.equal(due({ state: "off", runs: 1000 }), false);
});

test("a step that was given up is left alone, whatever it costs", () => {
  assert.deepEqual([due({ misses: 4 }), due({ misses: 5, givenUp: true }), due({ misses: 5, givenUp: true, runs: 1000, usd: 100 })], [true, false, false]);
  const { now: _n, nowOf: _o, was: _w, wasOf: _f, ...none } = standing({ version: 0, misses: 5, givenUp: true });
  assert.equal(timeToWrite(none, RULE), undefined);
});

// Counted 2026-12-23: ten runs against ten move by twenty points almost every time, though nothing has changed.
test("given up, it is tried once more when its codability has moved by a lot, and by more than chance moves it", () => {
  const given = (o: Partial<CodeStanding>) => timeToWrite(standing({ misses: 5, givenUp: true, ...o }), RULE);
  assert.match(given({ now: 0.25 })!, /^it was given up, tries without gain: 5; its code gave 60% of the model's answers then, and gives 25% now; 20 answer/);
  assert.ok(given({ now: 0.92 }), "up as well as down");
  assert.equal(given({ now: 0.45 }), undefined, "fifteen points are not twenty");
  assert.equal(given({ now: 0.25, nowOf: 10, wasOf: 10 }), undefined, "of ten runs that is an accident");
  assert.equal(given({ now: 0.25, runs: 19 }), undefined, "and no sooner than any other try");
});
