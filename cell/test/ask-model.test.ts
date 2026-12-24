// A code step that says "I am not sure about this one" (2026-12-23, the idea is AgentRun's: the cheap path answers what
// it can and hands the rest up). Before this a crystallized step was all or nothing: rules that settle nine cases of
// ten could not take over, because of the tenth.
import test from "node:test";
import assert from "node:assert/strict";
import { parseManifest } from "../src/manifest.js";
import type { StepContext, StepResult } from "../src/steps.js";
import { stepVerdicts } from "../src/verdicts.js";
import { DEFAULT_GOAL, DEFAULT_POLICY } from "../src/config.js";
import { ai, code, model, organism, thinker } from "./fixture.js";

const loading = (steps: Record<string, (ctx: StepContext) => StepResult>) => ({ loadModule: async (path: string) => async (ctx: StepContext) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx) });
const RULES = (extra = ""): string => code("sort", `prompt = "sort: {{input.text}}"\n${extra}`);
const rules = (ctx: StepContext): StepResult => (String(ctx.input.text).includes("invoice") ? { output: { text: "money" } } : { askModel: "no rule names it" });

test("sure: the model is not asked. Not sure: its answer is the step's, and it is paid for", async () => {
  const o = organism();
  o.write("thinker", thinker(RULES() + code("use")));
  const m = model(() => ({ text: "people", costUsd: 0.02 }));
  const seen: unknown[] = [];
  const cell = await o.open("thinker", { model: m }, loading({ sort: rules, use: (ctx) => { seen.push(ctx.state.sort); return { output: {} }; } }));
  o.ask(cell, "a", { text: "an invoice" });
  o.ask(cell, "b", { text: "hello" });
  const receipts = await cell.pump(2);
  assert.deepEqual(receipts.map((r) => [r.status, r.costUsd]), [["ok", 0], ["ok", 0.02]]);
  assert.deepEqual(seen, [{ text: "money" }, { text: "people" }], "the next step reads either one the same way");
  assert.deepEqual(m.calls.map((c) => c.prompt), ["sort: hello"]);
  const [sure, unsure] = o.medium.journal.read({ cell: "thinker", step: "sort" });
  assert.equal(sure!.unsure, undefined);
  assert.deepEqual([unsure!.executor, unsure!.unsure, unsure!.note], ["code", true, "the model was asked: no rule names it"]);
  o.cleanup();
});

test("a worker in another language says it in its answer line", async () => {
  const o = organism();
  o.write("thinker", thinker('\n[[steps]]\nname = "sort"\nexecutor = "code"\nprompt = "p"\nworker = "node steps/sort.mjs"\n'), { "steps/sort.mjs": `console.log(JSON.stringify({ ok: true, askModel: "too long" }));` });
  const m = model(() => ({ text: "x", costUsd: 0.01 }));
  const cell = await o.open("thinker", { model: m });
  o.ask(cell, "a");
  assert.equal((await cell.pump())[0]!.status, "ok");
  assert.equal(m.calls.length, 1);
  o.cleanup();
});

test("a draft in the shadow that is not sure neither agrees nor misses", async () => {
  const o = organism();
  o.write("thinker", thinker('\n[[steps]]\nname = "sort"\nexecutor = "shadow"\nprompt = "p"\nmodule = "steps/sort.mjs"\n'));
  const cell = await o.open("thinker", { model: model(() => ({ text: "money", costUsd: 0.01 })) }, loading({ sort: rules }));
  o.ask(cell, "a", { text: "an invoice" });
  o.ask(cell, "b", { text: "hello" });
  await cell.pump(2);
  assert.deepEqual(o.medium.journal.read({ step: "sort" }).map((e) => [e.shadowMatched, e.unsure]), [[true, undefined], [undefined, true]]);
  const [v] = stepVerdicts(o.medium.journal, DEFAULT_POLICY, () => DEFAULT_GOAL);
  assert.deepEqual(v!.shadow, { judged: 1, matched: 1, unsure: 1 });
  o.cleanup();
});

test("a canary run has asked the model anyway: its answer is taken, once, and nothing is compared", async () => {
  const o = organism();
  o.write("thinker", thinker(RULES("canary = 1")));
  const m = model(() => ({ text: "people", costUsd: 0.02 }));
  const cell = await o.open("thinker", { model: m }, loading({ sort: rules }));
  o.ask(cell, "b", { text: "hello" });
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, r!.costUsd, m.calls.length], ["ok", 0.02, 1]);
  assert.equal(o.medium.journal.read({ step: "sort" })[0]!.shadowMatched, undefined);
  o.cleanup();
});

// Issue 1 on GitHub (2026-12-22): the model was asked about "{{input.text}}", said that this is a template, and the check
// after it was content. A person sees a green mark, and it was paid for.
test("a question with a blank in it is not asked: a person is told what is missing, and nothing is paid", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("sort", "sort: {{input.text}} of {{input.from?}} by {{state.rules}}") + code("use")));
  const m = model(() => ({ text: "people", costUsd: 0.02 }));
  const cell = await o.open("thinker", { model: m });
  o.ask(cell, "a", { subject: "hello" });
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, m.calls.length, o.medium.budget.spent(), o.medium.delivery.depth("thinker")], ["needs_human", 0, 0, 0]);
  assert.match(r!.error!, /"sort" was not asked: .*input\.text, state\.rules/);
  assert.doesNotMatch(r!.error!, /input\.from/);
  o.cleanup();
});

test("without a prompt there is nothing to ask with, and the step says so", async () => {
  const o = organism();
  o.write("thinker", thinker(code("sort")));
  const cell = await o.open("thinker", { model: model(() => ({ text: "x", costUsd: 0 })) }, loading({ sort: () => ({ askModel: "no rule" }) }));
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "failed");
  assert.match(r!.error!, /"sort" asks the model \(no rule\) and has no prompt/);
  o.cleanup();
});

// Found 2026-12-24 at the first try on a live bot: its model writes the code of a step for more than five minutes, and
// every call on that machine had three.
test("a step that needs more time than the others says so, and only a step that asks a model may", async () => {
  const o = organism();
  o.write("thinker", thinker(`${ai("long")}max_minutes = 15\n${ai("short")}${code("use")}`));
  const m = model(() => ({ text: "x", costUsd: 0 }));
  const cell = await o.open("thinker", { model: m }, loading({ use: () => ({ output: {} }) }));
  o.ask(cell, "a");
  assert.equal((await cell.pump())[0]!.status, "ok");
  assert.deepEqual(m.calls.map((c) => c.timeoutMs), [15 * 60_000, undefined]);
  for (const bad of ["0", "-5", "1.5", '"long"', "61"]) assert.throws(() => parseManifest(thinker(`${ai("long")}max_minutes = ${bad}\n${code("use")}`)), /steps\.long: max_minutes/, bad);
  assert.throws(() => parseManifest(thinker(`${ai("think")}${code("use")}max_minutes = 5\n`)), /steps\.use: max_minutes.*asks no model/);
  o.cleanup();
});

test("a code step that keeps its prompt can reach the model, so it carries the throttles", () => {
  const without = (line: RegExp): string => thinker(RULES()).replace(line, "");
  assert.throws(() => parseManifest(without(/^max_runs_per_hour.*$/m)), /max_runs_per_hour/);
  assert.throws(() => parseManifest(without(/, "model"/)), /needs/);
  assert.ok(parseManifest(thinker(RULES() + ai("think") + code("end"))));
});
