// The guard on a step that stopped asking the model: when its code is still trusted, and when it is not.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { Quarantine } from "../src/canary.js";
import { readCodes } from "../src/diagnostics.js";
import { parseManifest } from "../src/manifest.js";
import { runSteps, type EngineOptions, type RunOutcome, type StepContext, type StepResult } from "../src/steps.js";

const manifest = (extra: string): string => `
name = "sorter"
domain = "demo"
workflow = "sort"
consumes = ["task.demo.asked"]
produces = ["task.demo.sorted"]
needs = ["delivery", "journal", "clock", "model"]
queue_limit = 10
max_runs_per_hour = 100

[[steps]]
name = "sort"
executor = "code"
module = "steps/sort.mjs"
prompt = "Sort it."
${extra}
`;

interface Bench {
  run(id: string, o?: { code?: unknown; model?: unknown; accept?: boolean }): Promise<RunOutcome>;
  asked: () => { code: number; model: number };
  held: () => string[];
  journal: MemoryJournal;
  trustAgain(): void;
  done(): void;
}

function bench(extra: string): Bench {
  const dir = mkdtempSync(join(tmpdir(), "canary-"));
  const clock = fixedClock();
  const journal = new MemoryJournal(clock);
  const quarantine = new Quarantine(join(dir, "quarantine.json"));
  const parsed = parseManifest(manifest(extra));
  const asked = { code: 0, model: 0 };
  return {
    journal,
    asked: () => ({ ...asked }),
    held: () => quarantine.list().map((q) => q.reason),
    trustAgain: () => void quarantine.clear("sorter", "sort"),
    done: () => rmSync(dir, { recursive: true, force: true }),
    async run(id, o = {}) {
      clock.advance(1000);
      const ctx = { cell: "sorter", workflow: "sort", type: "task.demo.asked", runId: id, input: { text: "same input" }, state: {}, config: {}, paths: { cellOut: dir } } as unknown as StepContext;
      const answer = (kind: "code" | "model", output: unknown) => async (): Promise<StepResult> => {
        asked[kind]++;
        return { output };
      };
      const options: EngineOptions = { journal, clock, quarantine, confirmAfter: 2, sample: () => true, runAcceptance: () => ({ ok: o.accept ?? true, output: "expected 3, got 4" }) };
      return runSteps(parsed, { code: answer("code", o.code ?? "A"), ai: answer("model", o.model ?? "A") }, ctx, options);
    },
  };
}

test("one disagreement is noted and changes nothing; the code's answer is still the answer", async () => {
  const b = bench("canary = 1.0");
  const outcome = await b.run("r1", { code: "A", model: "B" });
  assert.equal(outcome.status, "ok");
  assert.deepEqual(b.held(), []);
  const [code] = readCodes(b.journal, { confirmAfter: 2 });
  assert.equal(code!.code, "S0-canary-divergence");
  assert.ok(code!.freeze.aiHash && code!.freeze.codeHash);
  assert.notEqual(code!.freeze.aiHash, code!.freeze.codeHash, "two different answers have two different hashes");
  assert.equal(code!.freeze.codeHash, outcome.steps[0]!.outputHash);
  b.done();
});

test("a confirmed disagreement puts the step back on the model until a person trusts the code again", async () => {
  const b = bench("canary = 1.0");
  await b.run("r1", { model: "B" });
  await b.run("r2", { model: "B" });
  assert.equal(b.held().length, 1);
  const before = b.asked();
  await b.run("r3", { model: "B" });
  assert.deepEqual(b.asked(), { code: before.code, model: before.model + 1 }, "only the model is asked");
  b.trustAgain();
  await b.run("r4");
  assert.equal(b.asked().code, before.code + 1);
  b.done();
});

test("an agreement in between heals: the drift was a flake", async () => {
  const b = bench("canary = 1.0");
  await b.run("r1", { model: "B" });
  await b.run("r2");
  assert.deepEqual(b.held(), []);
  b.done();
});

test("a red acceptance command is believed at once", async () => {
  const b = bench('acceptance = "npm test"');
  await b.run("r1");
  assert.deepEqual(b.held(), []);
  assert.deepEqual(b.asked(), { code: 1, model: 0 });
  await b.run("r2", { accept: false });
  assert.match(b.held()[0]!, /acceptance regression/);
  await b.run("r3");
  assert.equal(b.asked().model, 1);
  b.done();
});

test("while an acceptance command runs, this process stays awake — the timer that renews the lease lives here", async () => {
  const cellRoot = mkdtempSync(join(tmpdir(), "acceptance-"));
  const clock = fixedClock();
  const parsed = parseManifest(manifest('acceptance = "sleep 0.4; echo expected 3, got 4; exit 1"\nacceptance_every = 1'));
  const quarantine = new Quarantine(join(cellRoot, "quarantine.json"));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const answer = async (): Promise<StepResult> => ({ output: "A" });
  const ctx = { cell: "sorter", workflow: "sort", type: "task.demo.asked", runId: "r1", input: {}, state: {}, config: {}, paths: { cellOut: cellRoot } } as unknown as StepContext;
  await runSteps(parsed, { code: answer, ai: answer }, ctx, { journal: new MemoryJournal(clock), clock, quarantine, sample: () => true, acceptanceCwd: cellRoot });
  clearInterval(timer);
  assert.ok(ticks >= 5, `only ${ticks} ticks in 400 ms`);
  assert.match(quarantine.list()[0]?.reason ?? "", /acceptance regression/, "and its exit code still counts");
  rmSync(cellRoot, { recursive: true, force: true });
});
