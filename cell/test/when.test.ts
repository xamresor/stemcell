// A declared precondition, and the two properties that make it PHYSICS rather than a habit: the step is
// never called, and the cell with a skipped last step says nothing at all.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { parseManifest } from "../src/manifest.js";
import { runSteps } from "../src/steps.js";


const NOW = Date.parse("2026-08-18T12:00:00Z");

/**
 * The mock returns what each step PRODUCES, because `when` is evaluated against live state — the output
 * the previous step just wrote, not the state the run started with. The first version of this test got
 * that wrong and the engine was right: a precondition that read stale state would be a precondition about
 * the past.
 */
function engine(calls: string[], outputs: Record<string, unknown> = {}) {
  const record = (kind: string) => async (step: { name: string }) => {
    calls.push(`${kind}:${step.name}`);
    return { output: outputs[step.name] ?? { ran: step.name }, ...(kind === "ai" ? { costUsd: 0.03 } : {}) };
  };
  return { ai: record("ai"), code: record("code") };
}

const MANIFEST = `
name = "t"
domain = "d"
workflow = "w"
cell_contract_version = 1
consumes = ["x"]
produces = ["y"]
concurrency = 1
queue_limit = 10
max_runs_per_hour = 10
needs = ["delivery", "journal", "clock", "budget", "model"]
effects = []

[[steps]]
name = "gather"
executor = "code"
module = "steps/gather.ts"

[[steps]]
name = "think"
executor = "ai"
when = "state.gather.items > 0"
prompt = "p"

# The manifest refuses to parse without this: an ai step may not be the LAST one when the cell publishes,
# or its answer would go out unchecked (invariant 4). Caught this very fixture when the rule landed.
[[steps]]
name = "check"
executor = "code"
module = "steps/check.ts"
`;

test("a step whose precondition fails is never called, so its cost is unreachable rather than avoided", async () => {
  const manifest = parseManifest(MANIFEST);
  const calls: string[] = [];
  const journal = new MemoryJournal(fixedClock(NOW));
  const ctx = { runId: "r1", cell: "t", workflow: "w", type: "x", input: {}, state: {}, config: {}, paths: { cellRoot: "/c", cellOut: "/c/out", cellRuns: "/c/runs", instanceRoot: "/i" } };
  const outcome = await runSteps(manifest, engine(calls, { gather: { items: [] } }) as never, ctx as never, { clock: fixedClock(NOW), journal } as never);

  assert.deepEqual(calls, ["code:gather", "code:check"], "the ai step was not called at all — nothing to avoid, nothing to remember");
  assert.equal(outcome.costUsd, 0);
  const think = outcome.steps.find((s) => s.name === "think")!;
  assert.equal(think.status, "skipped", "skipped is its own fact: calling it ok would let a report count work that never happened");
  assert.match(String(think.note), /state.gather.items is 0/);
  const noted = journal.read({ cell: "t", step: "think" })[0] as { name?: string };
  assert.equal(noted.name, "think", "its line has a name like every other line");
  assert.equal(outcome.status, "ok", "a run with nothing to do went fine — it did not fail");
});

test("the same manifest runs the step the moment there IS something", async () => {
  const manifest = parseManifest(MANIFEST);
  const calls: string[] = [];
  const journal = new MemoryJournal(fixedClock(NOW));
  const ctx = { runId: "r2", cell: "t", workflow: "w", type: "x", input: {}, state: {}, config: {}, paths: { cellRoot: "/c", cellOut: "/c/out", cellRuns: "/c/runs", instanceRoot: "/i" } };
  const outcome = await runSteps(manifest, engine(calls, { gather: { items: ["a", "b"] } }) as never, ctx as never, { clock: fixedClock(NOW), journal } as never);
  assert.deepEqual(calls, ["code:gather", "ai:think", "code:check"]);
  assert.equal(outcome.costUsd, 0.03);
});

test("a condition that is not the tiny grammar stops the manifest from existing at all", () => {
  assert.throws(() => parseManifest(MANIFEST.replace('when = "state.gather.items > 0"', 'when = "items are present"')), /not <path> <op> <number>/);
});
