// The runs view: every run of every cell, newest first, one row per run with its steps inside.
//
// Why a test first (2026-12-17): the per-cell page already listed one cell's journal, and the owner had no
// place that answered "what ran in the last hour, and what did each step cost". A run is the journal
// grouped by runId, so the only real decisions are how a run's status and cost are added up — and those
// are exactly the decisions that drift quietly if nobody pins them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { runsView } from "../src/observe.js";

function journalWith(): MemoryJournal {
  const clock = fixedClock();
  const j = new MemoryJournal(clock);
  const add = (runId: string, cell: string, step: string, extra: Record<string, unknown> = {}) => {
    j.append({ runId, cell, step, executor: "code", ms: 10, outputHash: "h", ...extra });
    clock.advance(1000);
  };
  add("r1", "lead-triage", "brief");
  add("r1", "lead-triage", "judge", { executor: "ai", ms: 4000, costUsd: 0.03 });
  add("r1", "lead-triage", "verify");
  add("r2", "day-brief", "collect");
  add("r2", "day-brief", "write", { executor: "ai", status: "needs_human", costUsd: 0.01, note: "no calendar access" });
  add("r3", "lead-triage", "brief", { status: "failed", note: "site answered 503" });
  return j;
}

test("one row per run, newest first, with its steps in order", () => {
  const v = runsView(journalWith(), {});
  assert.deepEqual(v.runs.map((r) => r.runId), ["r3", "r2", "r1"]);
  assert.deepEqual(v.runs[2]!.steps.map((s) => s.step), ["brief", "judge", "verify"]);
});

test("a run costs what its steps cost, and takes as long as its steps took", () => {
  const r1 = runsView(journalWith(), {}).runs.find((r) => r.runId === "r1")!;
  assert.equal(r1.costUsd, 0.03);
  assert.equal(r1.ms, 4020);
  assert.equal(r1.cell, "lead-triage");
});

test("the worst step decides the run: failed over needs_human over ok", () => {
  const byId = Object.fromEntries(runsView(journalWith(), {}).runs.map((r) => [r.runId, r.status]));
  assert.deepEqual(byId, { r1: "ok", r2: "needs_human", r3: "failed" });
});

test("a skipped step is not work: it does not turn a run into a failure", () => {
  const j = new MemoryJournal(fixedClock());
  j.append({ runId: "s", cell: "c", step: "a", executor: "code", ms: 1, outputHash: "h" });
  j.append({ runId: "s", cell: "c", step: "b", executor: "ai", ms: 0, outputHash: "h", status: "skipped" });
  assert.equal(runsView(j, {}).runs[0]!.status, "ok");
});

test("filters: one cell, one status, and a limit that counts runs, not steps", () => {
  const j = journalWith();
  assert.deepEqual(runsView(j, { cell: "lead-triage" }).runs.map((r) => r.runId), ["r3", "r1"]);
  assert.deepEqual(runsView(j, { status: "failed" }).runs.map((r) => r.runId), ["r3"]);
  assert.deepEqual(runsView(j, { limit: 2 }).runs.map((r) => r.runId), ["r3", "r2"]);
});

test("the totals say what the page shows, so the page never adds numbers itself", () => {
  const v = runsView(journalWith(), {});
  assert.deepEqual(v.totals, { runs: 3, ok: 1, needsHuman: 1, failed: 1, costUsd: 0.04 });
  assert.deepEqual(v.cells, ["day-brief", "lead-triage"]);
});

test("an empty journal is an empty page, not an error", () => {
  const v = runsView(new MemoryJournal(fixedClock()), {});
  assert.deepEqual(v.runs, []);
  assert.equal(v.totals.runs, 0);
});

test("page renders are runs too, and hidden unless asked for — every open tab writes one", () => {
  const j = new MemoryJournal(fixedClock());
  j.append({ runId: "r1", cell: "lead-triage", step: "judge", executor: "ai", ms: 5, outputHash: "h" });
  j.append({ runId: "serve:dashboard:1:1", cell: "dashboard", step: "look", executor: "observe", ms: 3, outputHash: "h" });
  j.append({ runId: "view:2", cell: "dashboard", step: "view", executor: "code", ms: 0, outputHash: "" });
  const v = runsView(j, {});
  assert.deepEqual(v.runs.map((r) => r.runId), ["r1"]);
  assert.deepEqual(v.cells, ["lead-triage"]);
  assert.equal(v.pageRuns, 2, "the page can say how many it hid");
  assert.equal(runsView(j, { pages: true }).runs.length, 3);
});

test("money in words: an unknown price is never a zero, and a subscription is not free", () => {
  const j = new MemoryJournal(fixedClock());
  const add = (runId: string, extra: Record<string, unknown>): void => void j.append({ runId, cell: "c", step: "think", executor: "ai", ms: 1, outputHash: "h", ...extra });
  add("cut", { status: "failed", countedUsd: 0.5 });
  add("plan", { costUsd: 0, onPlan: true, tokens: { input: 900, output: 12 } });
  add("paid", { costUsd: 0.021 });
  add("code", {});
  const v = runsView(j, {});
  const price = Object.fromEntries(v.runs.map((r) => [r.runId, r.price]));
  assert.deepEqual(price, { cut: "price unknown, $0.50 counted", plan: "on plan", paid: "$0.021", code: "" });
  assert.equal(v.price, "$0.021 + price unknown, $0.50 counted");
  assert.equal(v.runs.find((r) => r.runId === "plan")!.steps[0]!.price, "on plan");
  assert.deepEqual([v.totals.costUsd, v.totals.countedUsd], [0.021, 0.5]);
});
