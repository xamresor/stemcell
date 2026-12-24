// A shadow step with a `compare` block: the model stays the truth, the code path is judged on the DECISION.
// Before this, the two were compared by hash and a model step's free wording made a match impossible.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { compareOutputs } from "../src/compare.js";
import { parseManifest } from "../src/manifest.js";
import { runSteps } from "../src/steps.js";

const NOW = Date.parse("2026-12-17T12:00:00Z");
const HEAD = `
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
`;
const SHADOW = `${HEAD}
[[steps]]
name = "judge"
executor = "shadow"
prompt = "p"
module = "steps/judge-code.ts"
[steps.compare]
format = "jsonl"
key = "id"
equal = ["fit"]

[[steps]]
name = "check"
executor = "code"
module = "steps/check.ts"
`;
const AI_TEXT = { text: '{"id":"a","fit":"keep","why":"remote Laravel work"}\n{"id":"b","fit":"drop","why":"on site"}' };
const ctx = (runId: string) => ({ runId, cell: "t", workflow: "w", type: "x", input: {}, state: {}, config: {}, paths: { cellRoot: "/c", cellOut: "/c/out", cellRuns: "/c/runs", instanceRoot: "/i" } });
const engine = (code: unknown) => ({
  ai: async () => ({ output: AI_TEXT, costUsd: 0.02 }),
  code: async (step: { name: string }) => ({ output: step.name === "judge" ? code : { ok: true } }),
});

test("the code path agrees on every decision in its own words: the shadow run is a match", async () => {
  const journal = new MemoryJournal(fixedClock(NOW));
  const out = await runSteps(parseManifest(SHADOW), engine([{ id: "a", fit: "keep", why: "rule 1" }, { id: "b", fit: "drop", why: "rule 4" }]) as never, ctx("r1") as never, { clock: fixedClock(NOW), journal } as never);
  assert.equal(out.status, "ok");
  const judge = out.steps.find((s) => s.name === "judge")!;
  assert.equal(judge.shadowMatched, true);
  assert.equal(journal.read({ cell: "t", step: "judge" })[0]!.shadowMatched, true, "the window the nurse reads sees it");
});

test("one different decision is a mismatch, and the journal says which", async () => {
  const journal = new MemoryJournal(fixedClock(NOW));
  const out = await runSteps(parseManifest(SHADOW), engine([{ id: "a", fit: "keep" }, { id: "b", fit: "keep" }]) as never, ctx("r2") as never, { clock: fixedClock(NOW), journal } as never);
  const judge = out.steps.find((s) => s.name === "judge")!;
  assert.equal(judge.shadowMatched, false);
  const ev = journal.read({ cell: "t", step: "judge" }).find((e) => e.shadowMatched === false)!;
  assert.match(String(ev.note), /b\.fit/);
  assert.equal(out.status, "ok", "the model's answer is still the truth — a wrong draft does not fail the run");
});

test("nothing to compare is not a verdict: an empty answer leaves the window untouched", async () => {
  const journal = new MemoryJournal(fixedClock(NOW));
  const eng = { ai: async () => ({ output: { text: "" } }), code: async () => ({ output: [] }) };
  const out = await runSteps(parseManifest(SHADOW), eng as never, ctx("r3") as never, { clock: fixedClock(NOW), journal } as never);
  assert.equal(out.steps.find((s) => s.name === "judge")!.shadowMatched, undefined);
});

test("an answer in the middle of prose is still an answer: another model wraps it another way", () => {
  const spec = { format: "json" as const, equal: ["fit"] };
  const bare = { text: '{"fit": "keep"}' };
  for (const text of ['Sure!\n{"fit": "keep"}\nAnything else?', '```json\n{"fit": "keep"}\n```\n\nBecause of the price.', '[{"fit": "keep"}]'])
    assert.equal(compareOutputs(spec, bare, { text }).matched, true, text);
  assert.equal(compareOutputs(spec, bare, { text: "keep it" }).matched, false);
});

test("the manifest refuses a compare block that cannot decide anything, or sits on a step with nothing to compare", () => {
  assert.throws(() => parseManifest(SHADOW.replace('equal = ["fit"]', "equal = []")), /compare\.equal/);
  assert.throws(() => parseManifest(SHADOW.replace('format = "jsonl"', 'format = "xml"')), /compare\.format/);
  assert.throws(() => parseManifest(SHADOW.replace('equal = ["fit"]', 'equal = ["fit"]\ndear = "keep"')), /compare\.dear must be a list of answers/);
  assert.throws(() => parseManifest(SHADOW.replace('equal = ["fit"]', 'equal = ["fit"]\ndear = [["keep"]]')), /compare\.dear must be a list of answers/);
  assert.doesNotThrow(() => parseManifest(SHADOW.replace('equal = ["fit"]', 'equal = ["fit"]\ndear = ["keep", true, 1]')));
  const on = (how: string): string => `${HEAD}
[[steps]]
name = "judge"
${how}
[steps.compare]
format = "json"
equal = ["fit"]

[[steps]]
name = "check"
executor = "code"
module = "steps/check.ts"
`;
  assert.throws(() => parseManifest(on('executor = "code"\nmodule = "steps/judge.ts"')), /compare.*asks no model/);
  assert.doesNotThrow(() => parseManifest(on('executor = "ai"\nprompt = "p"')), "another model, or a draft that comes later, is compared by it");
});

test("a draft that disagrees is a measurement, not an alarm: a shadow miss raises no trouble code", async () => {
  const { readCodes } = await import("../src/diagnostics.js");
  const journal = new MemoryJournal(fixedClock(NOW));
  await runSteps(parseManifest(SHADOW), engine([{ id: "a", fit: "drop" }, { id: "b", fit: "drop" }]) as never, ctx("r5") as never, { clock: fixedClock(NOW), journal } as never);
  assert.deepEqual(readCodes(journal, { confirmAfter: 1 }), []);
});

test("a model step gets no tools unless it declares read tools, and nothing but read tools can be declared", async () => {
  const withTools = SHADOW.replace('prompt = "p"', 'prompt = "p"\ntools = ["Read", "Grep"]');
  const seen: unknown[] = [];
  const { makeAiExecutor } = await import("../src/executors.js");
  const model = { name: "fake", call: async (c: { tools?: string[] }) => { seen.push(c.tools); return { text: "x", costUsd: 0 }; } };
  const budget = { authorize: () => ({ holdId: "h" }), capture: () => {}, release: () => {} };
  const ai = makeAiExecutor({ model, budget, capUsd: 1, cellName: "t", cwd: "/c" } as never);
  const c = ctx("r6");
  await ai(parseManifest(withTools).steps[0]!, c as never);
  await ai(parseManifest(SHADOW).steps[0]!, c as never);
  assert.deepEqual(seen, [["Read", "Grep"], undefined]);
  assert.throws(() => parseManifest(SHADOW.replace('prompt = "p"', 'prompt = "p"\ntools = ["Bash"]')), /tools may only be Read, Glob, Grep/);
});
