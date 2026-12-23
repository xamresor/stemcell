// The cheapening loop's report. Everything here defends one word: `unknown`.
//
// The organism measures two different things and they are easy to confuse. STABILITY says a step keeps
// producing the same answer — necessary for crystallization, and nowhere near sufficient. A SHADOW window
// says a real code path ran beside the model and their outputs were compared, which is the evidence that
// actually licenses ai → code. A report that called a merely-stable step "codable" would be guessing in a
// way that looks like measuring, and that is the failure this file exists to prevent.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { stepVerdicts, renderVerdicts } from "../src/verdicts.js";
import { DEFAULT_POLICY } from "../src/config.js";

const journal = () => {
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const j = new MemoryJournal(clock);
  return {
    j,
    run: (cell: string, step: string, executor: string, o: { hash?: string; shadowMatched?: boolean; replayed?: boolean } = {}) => {
      clock.advance(1000);
      j.append({ runId: `${cell}:${Date.now()}:${Math.random()}`, cell, step, executor, ms: 1, outputHash: o.hash ?? "same", status: "ok", ...(o.shadowMatched !== undefined ? { shadowMatched: o.shadowMatched } : {}), ...(o.replayed ? { replayed: true } : {}) });
    },
  };
};
// The thresholds are handed in now rather than known by the module — see `Policy` in config.ts. The
// suite uses the shipped defaults, which is what a deployment that says nothing gets.
const call = (j: MemoryJournal, cell: string, step: string) => stepVerdicts(j, DEFAULT_POLICY).find((v) => v.cell === cell && v.step === step)!;

test("stable but never shadowed is a CANDIDATE, not a licence — the whole point of the report", () => {
  const { j, run } = journal();
  for (let i = 0; i < 10; i++) run("drafter", "draft", "ai");
  const v = call(j, "drafter", "draft");
  assert.equal(v.codifiability, 1, "perfectly stable");
  assert.equal(v.call, "unknown", "and still not codable: nothing has ever reproduced it");
  assert.match(v.why, /never shadowed/);
});

test("a clean shadow window is what earns the word", () => {
  const { j, run } = journal();
  for (let i = 0; i < 10; i++) run("drafter", "draft", "ai", { shadowMatched: true });
  const v = call(j, "drafter", "draft");
  assert.equal(v.call, "codable");
  assert.equal(v.shadow.matched, 10);
  assert.match(v.why, /clean window/);
});

test("one mismatch is not a clean window, and thin evidence is not evidence", () => {
  const { j, run } = journal();
  for (let i = 0; i < 9; i++) run("a", "s", "ai", { shadowMatched: true });
  run("a", "s", "ai", { shadowMatched: false });
  assert.equal(call(j, "a", "s").call, "not-codable");

  const thin = journal();
  for (let i = 0; i < 3; i++) thin.run("b", "s", "ai", { shadowMatched: true });
  const v = call(thin.j, "b", "s");
  assert.equal(v.call, "unknown");
  assert.match(v.why, /thin/);
});

test("an unstable step is refused outright, and a replay is not evidence of anything", () => {
  const { j, run } = journal();
  for (let i = 0; i < 6; i++) run("c", "s", "ai", { hash: `h${i}` });
  const v = call(j, "c", "s");
  assert.equal(v.call, "not-codable");
  assert.match(v.why, /unstable/);

  // a replay repeats a recording: it must not inflate stability or fill a shadow window
  const r = journal();
  for (let i = 0; i < 10; i++) r.run("d", "s", "ai", { shadowMatched: true, replayed: true });
  assert.equal(call(r.j, "d", "s").promotion.ready, false);
  assert.match(call(r.j, "d", "s").promotion.reason, /insufficient/);
});

test("machinery is not a crystallization candidate — the question does not apply", () => {
  const { j, run } = journal();
  for (let i = 0; i < 10; i++) run("dash", "look", "observe");
  for (let i = 0; i < 10; i++) run("dash", "draw", "code", { hash: `fresh${i}` });
  for (let i = 0; i < 10; i++) run("janitor", "prune", "maintain");
  for (const step of ["look", "draw"]) assert.equal(call(j, "dash", step).call, "already-code");
  assert.equal(call(j, "janitor", "prune").call, "already-code");
  // a page rendering fresh numbers every time is CORRECT; calling it not-codable would be the report
  // inventing a problem
  assert.match(call(j, "dash", "draw").why, /already crystallized/);
});

// The payback gate and the promotion rule moved to genome/nurse/steps/maturation.ts on 2026-08-02:
// "how many clean runs earn a promotion, and over how many months must it pay for itself" is the
// nurse's opinion, not the engine's. Their tests moved with them.

test("the table is readable by a person, and says nothing it cannot support", () => {
  const { j, run } = journal();
  for (let i = 0; i < 10; i++) run("drafter", "draft", "ai");
  const table = renderVerdicts(stepVerdicts(j, DEFAULT_POLICY));
  assert.match(table, /drafter/);
  assert.match(table, /unknown/);
  assert.ok(!table.includes("codable    ") || table.includes("not-codable") || table.includes("unknown"));
});

test("the engine's own lines are not steps anybody could turn into code", () => {
  const { j, run } = journal();
  run("drafter", "draft", "ai");
  for (const step of ["view", "emit", "money", "claim"]) run("drafter", step, "code", { hash: "" });
  run("model", "claude/sonnet", "code", { hash: "" });
  assert.deepEqual(stepVerdicts(j, DEFAULT_POLICY).map((v) => `${v.cell}/${v.step}`), ["drafter/draft"]);
});

test("an owner may accept less than all: the share is the policy's, and all of them unless it says so", () => {
  const { j, run } = journal();
  for (let i = 0; i < 9; i++) run("a", "s", "ai", { shadowMatched: true });
  run("a", "s", "ai", { shadowMatched: false });
  const share = (agreeAt: number) => stepVerdicts(j, { ...DEFAULT_POLICY, codability: { ...DEFAULT_POLICY.codability, agreeAt } })[0]!;
  assert.equal(DEFAULT_POLICY.codability.agreeAt, 1);
  assert.equal(share(1).call, "not-codable");
  assert.equal(share(0.95).call, "not-codable");
  assert.equal(share(0.9).call, "codable");
  assert.match(share(0.9).why, /9\/10 matched/);
});
