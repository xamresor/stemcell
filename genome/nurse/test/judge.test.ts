// The verdict table — v1's semantics on v2 signals, table-driven.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judge, initialRecord, type CellRecord, type Observation, type JudgeSettings } from "../steps/judge.js";

const CFG: JudgeSettings = { stallAfterMs: 10 * 60_000 };
const OK: Observation = { depth: 0, dead: 0 };

function runSweeps(observations: Observation[], start = initialRecord()) {
  let rec: CellRecord = start;
  const transitions = [];
  for (let i = 0; i < observations.length; i++) {
    const { next, transition } = judge(rec, observations[i]!, i + 1, CFG);
    rec = next;
    if (transition) transitions.push({ sweep: i + 1, ...transition });
  }
  return { rec, transitions };
}

test("stalled = a message lies there and the cell does not take it; taken is recovered", () => {
  const lies = (min: number): Observation => ({ depth: 1, dead: 0, untakenMs: min * 60_000 });
  const { transitions } = runSweeps([lies(9), lies(11), lies(20), OK]);
  assert.deepEqual(
    transitions.map((t) => `${t.sweep}:${t.severity}`),
    ["2:stalled", "4:recovered"],
  );
});

test("a cell that owes work and leaves nothing lying is at it, however long that takes", () => {
  const { rec } = runSweeps([{ depth: 3, dead: 0 }, { depth: 3, dead: 0 }]);
  assert.equal(rec.status, "up");
});

test("dead-letters: increase alerts, unchanged recovers, first sweep is baseline", () => {
  const { transitions } = runSweeps([
    { ...OK, dead: 2 }, // baseline — 2 dead on first sight is NOT an increase
    { ...OK, dead: 2 },
    { ...OK, dead: 3 }, // increase → alert
    { ...OK, dead: 3 }, // unchanged → recovered
  ]);
  assert.deepEqual(
    transitions.map((t) => `${t.sweep}:${t.severity}`),
    ["3:dead_letters", "4:recovered"],
  );
});

test("backlog: 3 strictly-growing depths alert; growth stopping recovers; 2-then-flat never fires", () => {
  const grow = (d: number): Observation => ({ depth: d, dead: 0 });
  const { transitions } = runSweeps([grow(1), grow(2), grow(3), grow(3)]);
  assert.deepEqual(
    transitions.map((t) => `${t.sweep}:${t.severity}`),
    ["3:backlog", "4:recovered"],
  );
  const flat = runSweeps([grow(1), grow(2), grow(2)]);
  assert.equal(flat.transitions.length, 0);
});

test("paused (budget exhausted) alerts immediately and clears on the next ok sweep", () => {
  const broke: Observation = { ...OK, budget: { spent: 10, limit: 10 } };
  const fine: Observation = { ...OK, budget: { spent: 3, limit: 10 } };
  const { transitions } = runSweeps([broke, fine]);
  assert.deepEqual(
    transitions.map((t) => `${t.sweep}:${t.severity}`),
    ["1:paused", "2:recovered"],
  );
});

test("no ledger (budget undefined) is unknown — never paused", () => {
  const { rec } = runSweeps([OK, OK]);
  assert.equal(rec.status, "up");
});

test("priority: stalled > paused > dead_letters > backlog when several fire at once", () => {
  const everything: Observation = { depth: 9, dead: 9, untakenMs: 99 * 60_000, budget: { spent: 9, limit: 5 } };
  const { rec } = runSweeps([{ ...everything }, { ...everything }], initialRecord());
  assert.equal(rec.status, "stalled");
  // without the stall, paused wins over dead/backlog
  const noStall: Observation = { ...everything, untakenMs: 1000 };
  const r2 = runSweeps([{ ...OK, dead: 0 }, noStall]);
  assert.equal(r2.rec.status, "paused");
});

test("flapping: the 3rd transition within 10 sweeps carries the flag", () => {
  const stalledObs: Observation = { depth: 5, dead: 0, untakenMs: 99 * 60_000 };
  const { transitions } = runSweeps([stalledObs, OK, stalledObs, OK]);
  assert.equal(transitions.length, 4);
  assert.equal(transitions[0]!.flapping, false);
  assert.equal(transitions[2]!.flapping, true); // 3rd transition inside the window
});
