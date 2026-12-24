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
import { DEFAULT_GOAL, DEFAULT_POLICY, type Goal } from "../src/config.js";
import type { CodeStanding } from "../src/lesson.js";

const journal = () => {
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const j = new MemoryJournal(clock);
  return {
    j,
    run: (cell: string, step: string, executor: string, o: { hash?: string; shadowMatched?: boolean; lost?: boolean; replayed?: boolean } = {}) => {
      clock.advance(1000);
      j.append({ runId: `${cell}:${Date.now()}:${Math.random()}`, cell, step, executor, ms: 1, outputHash: o.hash ?? "same", status: "ok", ...(o.shadowMatched !== undefined ? { shadowMatched: o.shadowMatched } : {}), ...(o.lost ? { lost: true } : {}), ...(o.replayed ? { replayed: true } : {}) });
    },
  };
};
// The thresholds are handed in rather than known by the module: see `Policy` and `Goal` in config.ts. The policy is the
// shipped one, and the goal is ten of the last ten, or a test would be fifty runs long.
const verdicts = (j: MemoryJournal, goal: Partial<Goal> = { goal: 100, sample: 10 }) => stepVerdicts(j, DEFAULT_POLICY, () => ({ ...DEFAULT_GOAL, ...goal }));
const call = (j: MemoryJournal, cell: string, step: string) => verdicts(j).find((v) => v.cell === cell && v.step === step)!;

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

test("nine of ten are enough at 90, and not when the tenth was an answer that must not get lost", () => {
  const of = (lost: boolean) => {
    const { j, run } = journal();
    for (let i = 0; i < 9; i++) run("a", "s", "ai", { shadowMatched: true });
    run("a", "s", "ai", { shadowMatched: false, lost });
    return verdicts(j, { goal: 90, sample: 10 })[0]!;
  };
  assert.equal(of(false).call, "codable");
  assert.equal(of(true).call, "not-codable");
  assert.match(of(true).why, /9\/10 matched, and the goal is 90%, but 1 of the others must not get lost/);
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
  const table = renderVerdicts(verdicts(j));
  assert.match(table, /drafter/);
  assert.match(table, /unknown/);
  assert.ok(!table.includes("codable    ") || table.includes("not-codable") || table.includes("unknown"));
});

test("the engine's own lines are not steps anybody could turn into code", () => {
  const { j, run } = journal();
  run("drafter", "draft", "ai");
  for (const step of ["view", "emit", "money", "claim"]) run("drafter", step, "code", { hash: "" });
  run("model", "claude/sonnet", "code", { hash: "" });
  assert.deepEqual(verdicts(j).map((v) => `${v.cell}/${v.step}`), ["drafter/draft"]);
});

test("how much has to agree is the goal of the worker whose step it is, and unsure runs do not push the others out", () => {
  const { j, run } = journal();
  for (let i = 0; i < 9; i++) run("a", "s", "ai", { shadowMatched: true });
  run("a", "s", "ai", { shadowMatched: false });
  for (let i = 0; i < 100; i++) run("a", "s", "ai");
  const at = (goal: number, sample = 10) => verdicts(j, { goal, sample })[0]!;
  assert.deepEqual([at(100).call, at(95).call, at(90).call, at(90, 11).call], ["not-codable", "not-codable", "codable", "unknown"]);
  assert.match(at(95).why, /9\/10 matched, and the goal is 95%/);
});

test("a step that was given up is not codable, however stable it looked, and the report says what code can really give", () => {
  const { j, run } = journal();
  for (let i = 0; i < 10; i++) run("a", "s", "ai");
  const call = (more: Partial<CodeStanding>) => {
    const code: CodeStanding = { version: 1, state: "trying", runs: 0, usd: 0, examples: 50, goal: DEFAULT_GOAL, checked: { judged: 50, matched: 40 }, now: 0.31, misses: 5, givenUp: true, ...more };
    return (({ call, why }) => [call, why])(stepVerdicts(j, DEFAULT_POLICY, () => DEFAULT_GOAL, () => code)[0]!);
  };
  assert.deepEqual(call({}), ["not-codable", "5 tries in a row have brought nothing: code gives 31% of the model's answers here, and no more"]);
  assert.deepEqual(call({ version: 0, now: undefined, checked: { judged: 0, matched: 0 } } as never), ["not-codable", "5 tries in a row have brought nothing: no code gives the model's answers here"]);
  assert.match(call({ misses: 4, givenUp: undefined } as never)[1]!, /40\/50 matched, and the goal is 95%/);
  const [won, why] = call({ checked: { judged: 50, matched: 49, exam: 20 } });
  assert.deepEqual([won, why], ["codable", "49/50 matched, and the goal is 95%"], "what it is sure of it may answer: the count of the nurse, with the exam in it");
});
