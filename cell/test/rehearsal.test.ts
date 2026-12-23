// Trying a code draft on what the model has already answered (2026-12-23, the idea is AgentRun's backtest).
//
// A shadow run judges a draft on new messages only: change one rule, and ten more have to arrive before anybody knows
// whether it was for the better. The answers are paid for already, so they are kept, and the next draft is tried on them
// in a second, for nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { casesKept, casesOf, type Case } from "../src/cases.js";
import { makeCodeExecutor } from "../src/executors.js";
import { parseManifest } from "../src/manifest.js";
import { rehearse } from "../src/rehearsal.js";
import type { StepContext, StepResult } from "../src/steps.js";
import { ai, code, model, organism, thinker, type Organism } from "./fixture.js";

const loading = (steps: Record<string, (ctx: StepContext) => StepResult>) => ({ loadModule: async (path: string) => async (ctx: StepContext) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx) });
const SHADOW = (extra = ""): string => `\n[[steps]]\nname = "sort"\nexecutor = "shadow"\nprompt = "p"\nmodule = "steps/sort.mjs"\n${extra}`;
const DAY = 86_400_000;

const kept = (o: Organism, step = "sort"): Case[] => casesOf(join(o.root, "out", "cells", "thinker"), step);

async function runs(o: Organism, toml: string, texts: string[], draft: (ctx: StepContext) => StepResult = () => ({ output: {} })): Promise<void> {
  o.write("thinker", toml);
  const cell = await o.open("thinker", { model: model((c, n) => ({ text: `answer ${n}`, costUsd: 0.01 })) }, loading({ sort: draft, before: () => ({ output: { n: 1 } }) }));
  for (const text of texts) {
    o.ask(cell, text, { text });
    await cell.pump();
    o.medium.clock.advance(1000);
  }
}

test("a step with a draft beside it keeps what the model was asked and what it answered", async () => {
  const o = organism();
  await runs(o, thinker(code("before") + SHADOW()), ["a", "b"], (ctx) => { ctx.state.before = "changed by the draft"; return { output: {} }; });
  const [a, b] = kept(o);
  assert.deepEqual([a!.input, a!.state, a!.output, a!.type, a!.costUsd], [{ text: "a" }, { before: { n: 1 } }, { text: "answer 1" }, "task.demo.asked", 0.01]);
  assert.deepEqual([b!.runId, b!.output], ["b", { text: "answer 2" }]);
  o.cleanup();
});

test("only the newest, and none that are old: they may hold a person's words", async () => {
  const o = organism();
  await runs(o, thinker(SHADOW("cases = 3")), ["a", "b", "c", "d"]);
  assert.deepEqual(kept(o).map((c) => c.input.text), ["b", "c", "d"]);
  o.medium.clock.advance(31 * DAY);
  await runs(o, thinker(SHADOW("cases = 3")), ["e"]);
  assert.deepEqual(kept(o).map((c) => c.input.text), ["e"]);
  o.cleanup();
});

test("two hundred of them unless the manifest says another number, and none that is a whole document", async () => {
  const kept200 = (step: string): number => casesKept(parseManifest(thinker(step)).steps[0]!);
  assert.deepEqual([kept200(ai("sort")), kept200(ai("sort") + "cases = 60"), kept200(code("sort"))], [200, 60, 0]);
  const o = organism();
  await runs(o, thinker(ai("sort")), ["a", "long ".repeat(60_000)]);
  assert.deepEqual(kept(o).map((c) => c.input.text), ["a"]);
  o.cleanup();
});

test("a worker nobody runs any more does not keep them for ever: opening it is enough", async () => {
  const o = organism();
  await runs(o, thinker(SHADOW()), ["a"]);
  o.medium.clock.advance(31 * DAY);
  await o.open("thinker", { model: model(() => ({ text: "", costUsd: 0 })) }, loading({}));
  assert.deepEqual(kept(o), []);
  o.cleanup();
});

test("a plain model step keeps its answers too: its first draft is written from them. Zero switches it off", async () => {
  const o = organism();
  await runs(o, thinker(ai("sort")), ["a"]);
  assert.equal(kept(o).length, 1);
  await runs(o, thinker(ai("sort") + "cases = 2"), ["b", "c"]);
  assert.equal(kept(o).length, 2, "and the number is the manifest's");
  o.cleanup();
  const off = organism();
  await runs(off, thinker(SHADOW("cases = 0")), ["a"]);
  assert.equal(existsSync(join(off.root, "out", "cells", "thinker", "cases")), false);
  off.cleanup();
});

test("what the rules were not sure about is kept with the model's answer: that is where the next rule comes from", async () => {
  const o = organism();
  await runs(o, thinker(code("sort", 'prompt = "p"')), ["a", "invoice"], (ctx) => (ctx.input.text === "invoice" ? { output: { text: "money" } } : { askModel: "no rule" }));
  assert.deepEqual(kept(o).map((c) => [c.input.text, c.output]), [["a", { text: "answer 1" }]]);
  o.cleanup();
});

test("the draft is tried on every case, and nothing is asked, written down or sent", async () => {
  const o = organism();
  await runs(o, thinker(SHADOW()), ["a", "b", "c", "d"]);
  const lines = o.medium.journal.read().length;
  const manifest = parseManifest(thinker(SHADOW()));
  const paths = { cellRoot: join(o.root, "genome", "thinker"), cellOut: join(o.root, "out", "cells", "thinker"), cellRuns: join(o.root, "runs", "thinker"), instanceRoot: o.root };
  const where: string[] = [];
  const draft = (ctx: StepContext): StepResult => {
    where.push(ctx.paths.cellOut);
    if (ctx.input.text === "a") return { output: { text: "answer 1" } };
    if (ctx.input.text === "b") return { output: { text: "something else" } };
    if (ctx.input.text === "c") return { askModel: "never seen one like it" };
    throw new Error("cannot read d");
  };
  const rows = await rehearse({ manifest, step: manifest.steps[0]!, cases: kept(o), code: makeCodeExecutor(paths.cellRoot, loading({ sort: draft }).loadModule), config: {}, paths });
  assert.deepEqual(rows.map((r) => [r.said, r.note]), [["agreed", undefined], ["differed", undefined], ["not sure", "never seen one like it"], ["failed", "cannot read d"]]);
  assert.ok(where.every((d) => d !== paths.cellOut && !existsSync(d)), "the draft wrote into a folder of its own, and it is gone");
  assert.equal(o.medium.journal.read().length, lines);
  assert.deepEqual(readdirSync(paths.cellOut), ["cases"]);
  o.cleanup();
});

test("the manifest refuses what could not mean anything", () => {
  assert.throws(() => parseManifest(thinker(code("sort", "cases = 5"))), /cases.*no model/);
  assert.throws(() => parseManifest(thinker(SHADOW("cases = -1"))), /cases must be/);
});
