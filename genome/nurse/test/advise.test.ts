// The episode LAW — the two 2026-07-11 bug classes must be impossible by construction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advise, type CheckResult } from "../steps/advise.js";

const check = (value: number | undefined, threshold = 1): CheckResult => ({
  latchKey: "differentiation",
  envType: "task.ops.differentiation_requested",
  value,
  condition: (v) => v > threshold,
  payload: {},
  detail: `complexity ${value} > ${threshold}`,
});

test("once per episode: condition holding across sweeps commands exactly once", () => {
  const commands: Record<string, boolean> = {};
  assert.equal(advise(commands, [check(3)]).length, 1);
  assert.equal(advise(commands, [check(3)]).length, 0);
  assert.equal(advise(commands, [check(3)]).length, 0);
});

test("THE double-split class, dead: unknown NEVER clears the latch", () => {
  const commands: Record<string, boolean> = {};
  advise(commands, [check(3)]); // episode starts
  advise(commands, [check(undefined)]); // the check itself failed — unknown
  const after = advise(commands, [check(3)]); // condition never cleared — same episode
  assert.equal(after.length, 0); // v1 would have re-issued here (second split)
  assert.equal(commands.differentiation, true);
});

test("THE stuck-latch class, dead: the CONDITION clearing resets the latch — a new episode commands again", () => {
  const commands: Record<string, boolean> = {};
  advise(commands, [check(3)]); // episode 1
  advise(commands, [check(1)]); // measured back within bounds — episode over
  assert.equal(commands.differentiation, false);
  assert.equal(advise(commands, [check(3)]).length, 1); // episode 2 commands again
});

test("independent latches: per-step mimicry keys do not interfere", () => {
  const commands: Record<string, boolean> = {};
  const mimicry = (step: string, v: number | undefined): CheckResult => ({
    latchKey: `mimicry:${step}`,
    envType: "task.ops.mimicry_requested",
    value: v,
    condition: (x) => x >= 0.8,
    payload: { step },
    detail: `${step}=${v}`,
  });
  const first = advise(commands, [mimicry("create", 1), mimicry("write", 0.2), mimicry("delete", undefined)]);
  assert.deepEqual(first.map((a) => a.latchKey), ["mimicry:create"]);
  assert.equal(commands["mimicry:create"], true);
  assert.equal(commands["mimicry:write"], false); // measured below the bar — cleared, not latched
  assert.equal("mimicry:delete" in commands, false); // unknown — untouched
});
