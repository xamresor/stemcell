// The views a person opens when something is wrong: they have to answer then too (found 2027-01-02, beside the Blood version).
import test from "node:test";
import assert from "node:assert/strict";
import { Ledger, MemoryDelivery, MemoryJournal, fixedClock } from "@stem-cell/medium";
import { DEFAULT_POLICY } from "../src/config.js";
import { codeForError } from "../src/diagnostics.js";
import { cellView, organismView, reportOf, type ObserveDeps } from "../src/observe.js";
import { hourIsFull, humanInbox } from "../src/projections.js";
import { StaticRegistry } from "../src/registry.js";

const line = (cell: string, runId: string, more: Record<string, unknown> = {}) => ({ runId, cell, step: "s", executor: "code" as const, ms: 1, outputHash: "h", status: "ok" as const, ...more });

function deps(over: Partial<ObserveDeps> = {}) {
  const clock = fixedClock();
  const journal = new MemoryJournal(clock);
  const budget = new Ledger(":memory:", { limitUsd: 1, clock });
  const registry = new StaticRegistry(["a", "b"].map((name) => ({ name, domain: "d", consumes: [], produces: [], cell_contract_version: 1, steps: [{ name: "s", executor: "code" }] })));
  const d: ObserveDeps = { journal, delivery: new MemoryDelivery({ clock }), budget, registry, policy: DEFAULT_POLICY, nowMs: clock.now(), ...over };
  return { d, journal, clock, done: () => budget.close() };
}

test("settings of one worker that cannot be read do not close the page with all workers", () => {
  const t = deps({ isEnabled: (name) => { if (name === "b") throw new Error("a secret in the settings"); return true; } });
  const v = organismView(t.d);
  assert.deepEqual(v.cells.map((c) => c.name), ["a", "b"], "its queue still grows, so it stays in sight");
  assert.equal(v.totals.disabled, 0);
  assert.ok(reportOf(t.d, new Date(0).toISOString()));
  t.done();
});

test("how steady a step is, is one number on every page: both read the window from the policy", () => {
  const policy = { ...DEFAULT_POLICY, codability: { ...DEFAULT_POLICY.codability, window: 2, minRuns: 2 } };
  const t = deps({ policy });
  for (const [i, outputHash] of ["x", "x", "y", "y"].entries()) t.journal.append(line("a", `r${i}`, { inputHash: "same", outputHash }));
  const all = organismView(t.d).cells.find((c) => c.name === "a")!.stability!;
  const one = cellView(t.d, "a").stability;
  assert.notEqual(all[0]!.measured, undefined);
  assert.equal(one[0]!.measured, all[0]!.measured);
  t.done();
});

test("a worker without a name is found nowhere, whatever the others have done", () => {
  const t = deps();
  t.journal.append(line("a", "r1"));
  const v = cellView(t.d, "");
  assert.deepEqual([v.found, v.recent.length], [false, 0]);
  t.done();
});

test("a run with a space in its name keeps all of it in the list of what waits", () => {
  const t = deps();
  t.journal.append(line("a", "order 7 of May", { status: "needs_human", note: "which one?" }));
  assert.deepEqual(humanInbox(t.journal).map((i) => [i.cell, i.runId, i.taskKey]), [["a", "order 7 of May", "order 7 of May"]]);
  t.done();
});

test("only what is about money is filed under money", () => {
  assert.equal(codeForError(new Error("budget: actual 2 exceeded cap 1 on h1")), "S0-budget-exceeded");
  for (const words of ["rate limit exceeded", "file size exceeds 20 MB", "maximum call stack size exceeded"]) assert.equal(codeForError(new Error(words)), "S0-step-failed", words);
});

test("the limit of an hour counts runs, and a run may have many lines", () => {
  const t = deps();
  for (const run of ["r1", "r2"]) for (let i = 0; i < 5; i++) t.journal.append(line("a", run));
  assert.deepEqual([3, 2].map((most) => hourIsFull(t.journal, "a", t.clock.now(), most)), [false, true]);
  t.clock.advance(2 * 3_600_000);
  assert.equal(hourIsFull(t.journal, "a", t.clock.now(), 2), false);
  t.done();
});
