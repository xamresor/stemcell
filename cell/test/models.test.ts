// Which model answers a worker, who wrote it down, and the same questions put to several models (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelFailure, type ModelPort, type ModelsPort } from "@stem-cell/medium";
import { casesOf } from "../src/cases.js";
import { measure, type Contender } from "../src/measure.js";
import { parseManifest } from "../src/manifest.js";
import { runsInLastHour } from "../src/projections.js";
import { ai, code, model, organism, thinker, type Organism } from "./fixture.js";

const listOf = (ports: Record<string, ModelPort>): ModelsPort => ({ names: () => Object.keys(ports), port: (n) => ports[n] });
const say = (o: Organism, file: string, config: unknown): void => {
  const dir = join(o.root, "out", "config", file.includes("/") ? file.split("/")[0]! : "");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(o.root, "out", "config", file), JSON.stringify(config));
};

test("the owner's word for a worker picks from the machine's list; the worker's own hint never does", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("sort")), {}, { model: "haiku" });
  const machine = model(() => ({ text: "from the machine's own", costUsd: 0 }));
  const haiku = model(() => ({ text: "from haiku", costUsd: 0 }));
  const home = model(() => ({ text: "from home", costUsd: 0 }));
  const ports = { model: machine, models: listOf({ haiku, home }) };
  const asked = async (key: string): Promise<void> => {
    const cell = await o.open("thinker", ports);
    o.ask(cell, key);
    await cell.pump();
  };
  await asked("a");
  assert.deepEqual([machine.calls.length, haiku.calls.length], [1, 0], "a shipped hint does not send letters to another service");
  assert.equal(machine.calls[0]!.model, "haiku", "but it goes along, as before");
  say(o, "cells/thinker.json", { model: "home" });
  await asked("b");
  assert.deepEqual([home.calls.length, home.calls[0]!.model], [1, undefined]);
  say(o, "cells/thinker.json", {});
  say(o, "organism.json", { model: "haiku" });
  await asked("c");
  assert.equal(haiku.calls.length, 1, "the owner's word for everybody counts too");
  o.cleanup();
});

test("the journal and the kept case say which model answered", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("sort")));
  const cell = await o.open("thinker", { model: model(() => ({ text: "x", model: "maker/small-2026", costUsd: 0.01 }), { provider: "maker" }) });
  o.ask(cell, "a", { text: "one" });
  await cell.pump();
  const line = o.medium.journal.read({ cell: "thinker", step: "sort" })[0]!;
  assert.deepEqual([line.model, line.provider], ["maker/small-2026", "maker"]);
  assert.equal(casesOf(cell.paths.cellOut, "sort")[0]!.model, "maker/small-2026");
  o.cleanup();
});

test("a refusal that would only repeat itself goes to a person at once, and is paid for once", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("sort")));
  const m = model(() => { throw new ModelFailure("the answer was cut off: $1 buys 90 tokens of it", { costUsd: 0.2, askPerson: true }); });
  const cell = await o.open("thinker", { model: m });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, r!.costUsd, m.calls.length], ["needs_human", 0.2, 1]);
  assert.match(r!.error!, /cut off/);
  assert.equal(o.medium.delivery.depth("thinker"), 0);
  o.cleanup();
});

const SORT = `
[[steps]]
name = "sort"
executor = "ai"
prompt = "Sort this: {{input.text}}"
[steps.compare]
format = "json"
equal = ["kind"]
`;

interface Trial { o: Organism; toml: string }

/** A worker with `n` answered questions behind it: 0, 1, 2 … and each is "even" or "odd". */
async function answered(n: number, toml = thinker(SORT)): Promise<Trial> {
  const o = organism();
  o.write("thinker", toml);
  const cell = await o.open("thinker", { model: model((c) => ({ text: kind(c.prompt), model: "small-1", costUsd: 0.01 })) });
  for (let i = 0; i < n; i++) {
    o.ask(cell, `q${i}`, { text: String(i) });
    await cell.pump();
    o.medium.clock.advance(1000);
  }
  return { o, toml };
}
const number = (prompt: string): number => Number(/Sort this: (\d+)/.exec(prompt)![1]);
const kind = (prompt: string): string => JSON.stringify({ kind: number(prompt) % 2 ? "odd" : "even", why: `it is ${number(prompt)}` });

function trial({ o, toml }: Trial, contenders: Contender[], over: Partial<Parameters<typeof measure>[0]> = {}): ReturnType<typeof measure> {
  const manifest = parseManifest(toml);
  const step = manifest.steps[0]!;
  const cellRoot = join(o.root, "genome", "thinker");
  const cellOut = join(o.root, "out", "cells", "thinker");
  return measure({
    manifest, step, contenders, cases: casesOf(cellOut, step.name), maxUsd: 1, budget: o.medium.budget, clock: o.medium.clock, journal: o.medium.journal,
    config: {}, paths: { cellRoot, cellOut, cellRuns: join(o.root, "runs", "thinker"), instanceRoot: o.root }, ...over,
  });
}

test("the same questions, the same prompt, several models: who agrees, for how much, and how fast", async () => {
  const t = await answered(4);
  const dear = model((c) => ({ text: `Sure!\n${kind(c.prompt)}`, model: "big-1", costUsd: 0.05 }));
  const weak = model((c) => ({ text: JSON.stringify({ kind: "even" }), costUsd: number(c.prompt) ? 0.002 : 0.001 }));
  const r = await trial(t, [{ name: "big", port: dear }, { name: "weak", port: weak }]);
  assert.deepEqual(r.models.map((m) => [m.name, m.agreed, m.compared, m.failed, m.usdEach]), [["big", 4, 4, 0, 0.05], ["weak", 2, 4, 0, 0.00175]]);
  assert.equal(r.models[0]!.model, "big-1");
  assert.equal(r.reference, "the answers given then (small-1)");
  assert.equal(r.cases.length, 4);
  assert.match(r.cases[1]!.answers.weak!.note!, /kind "even" \(then "odd"\)/, "a person who decides sees both answers");
  assert.deepEqual(r.models.map((m) => m.self), [undefined, undefined]);
  assert.equal(dear.calls[0]!.prompt, "Sort this: 0", "exactly what a run would ask");
  assert.deepEqual([r.spend.costUsd.toFixed(3), o4(t.o.medium.budget.spent())], ["0.207", 0.247], "and it is in the owner's budget like any other call");
  t.o.cleanup();
});
const o4 = (n: number): number => Math.round(n * 1e4) / 1e4;

test("one of the models can be the measure of the others", async () => {
  const t = await answered(4);
  const wise = model((c) => ({ text: JSON.stringify({ kind: number(c.prompt) === 3 ? "prime" : JSON.parse(kind(c.prompt)).kind }), costUsd: 0.05 }));
  const small = model((c) => ({ text: kind(c.prompt), costUsd: 0.001 }));
  const r = await trial(t, [{ name: "wise", port: wise }, { name: "small", port: small }], { reference: "wise" });
  assert.equal(r.reference, "wise");
  assert.deepEqual(r.models.map((m) => [m.name, m.agreed, m.compared]), [["wise", 4, 4], ["small", 3, 4]]);
  assert.deepEqual([r.then!.agreed, r.then!.compared], [3, 4], "and the answers given then are measured too");
  await assert.rejects(trial(t, [{ name: "small", port: small }], { reference: "wise" }), /wise/);
  t.o.cleanup();
});

test("a model that is compared with its own answers is marked: it only repeats itself", async () => {
  const t = await answered(2);
  const same = model((c) => ({ text: kind(c.prompt), model: "small-1", costUsd: 0.01 }));
  const other = model((c) => ({ text: kind(c.prompt), model: "big-1", costUsd: 0.05 }));
  const both = [{ name: "same", port: same }, { name: "other", port: other }];
  assert.deepEqual((await trial(t, both)).models.map((m) => m.self ?? false), [true, false]);
  assert.deepEqual((await trial(t, both, { reference: "other" })).models.map((m) => m.self ?? false), [false, true]);
  t.o.cleanup();
});

test("the limit of money holds: it stops between two questions, and every model has answered the same ones", async () => {
  const t = await answered(6);
  const dear = model((c) => ({ text: kind(c.prompt), costUsd: 0.2 }));
  const other = model((c) => ({ text: kind(c.prompt), costUsd: 0.1 }));
  const r = await trial(t, [{ name: "dear", port: dear }, { name: "other", port: other }]);
  assert.deepEqual([dear.calls.length, other.calls.length], [3, 3], "0.3 a question, and a fourth would pass one dollar");
  assert.match(r.stopped!, /3 of 6/);
  assert.ok(dear.calls.every((c) => c.capUsd <= 0.5), "no call may take more than its share of what is left");
  const poor = await trial(t, [{ name: "dear", port: dear }], { maxUsd: 100, budget: { ...t.o.medium.budget, authorize: () => null, whyNot: () => "the day's limit is reached" } as never });
  assert.match(poor.stopped!, /day's limit/);
  t.o.cleanup();
});

test("a model that cannot be asked leaves the trial, and the others go on", async () => {
  const t = await answered(3);
  const gone = model(() => { throw new ModelFailure("not logged in", { costUsd: 0, retryAfterMs: 900_000 }); });
  const clumsy = model((c) => { if (number(c.prompt) === 1) throw new Error("broken pipe"); return { text: kind(c.prompt), costUsd: 0 }; });
  const r = await trial(t, [{ name: "gone", port: gone }, { name: "clumsy", port: clumsy }], { maxUsd: 9 });
  assert.deepEqual([gone.calls.length, r.models[0]!.out], [1, "not logged in"]);
  assert.deepEqual([r.models[1]!.agreed, r.models[1]!.compared, r.models[1]!.failed], [2, 2, 1]);
  assert.ok(o4(t.o.medium.budget.assumed()) > 0, "what broke in the middle has no known price, so its share is taken");
  t.o.cleanup();
});

test("models of the owner's own machine are asked one after another, all of them everything", async () => {
  const t = await answered(3);
  let now = 0;
  let most = 0;
  const slow = (): ModelPort & { calls: unknown[] } => model(async (c) => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
    return { text: kind(c.prompt), costUsd: 0 };
  }, { own: true });
  const [a, b] = [slow(), slow()];
  const r = await trial(t, [{ name: "a", port: a }, { name: "b", port: b }]);
  assert.equal(most, 1);
  assert.deepEqual(r.models.map((m) => [m.agreed, m.free]), [[3, true], [3, true]]);
  t.o.cleanup();
});

test("the step's own code stands in the same table, for nothing", async () => {
  const t = await answered(4, thinker(SORT.replace('executor = "ai"', 'executor = "shadow"\nmodule = "steps/sort.mjs"')));
  const r = await trial(t, [{ name: "m", port: model((c) => ({ text: kind(c.prompt), costUsd: 0 })) }], { code: async () => ({ output: { text: JSON.stringify({ kind: "even" }) } }) });
  assert.deepEqual([r.code!.agreed, r.code!.compared], [2, 4]);
  t.o.cleanup();
});

test("without a declared decision the texts are kept side by side, and nobody is called wrong", async () => {
  const t = await answered(2, thinker(ai("sort", "Sort this: {{input.text}}")));
  const r = await trial(t, [{ name: "m", port: model(() => ({ text: "another wording", costUsd: 0 })) }]);
  assert.deepEqual([r.models[0]!.compared, r.models[0]!.agreed], [0, 0]);
  assert.equal(r.cases[0]!.answers.m!.text, "another wording");
  t.o.cleanup();
});

test("one line in the journal, a file in the worker's folder, and the hourly limit is not touched", async () => {
  const t = await answered(2);
  const before = runsInLastHour(t.o.medium.journal, "thinker", t.o.medium.clock.now());
  await trial(t, [{ name: "m", port: model((c) => ({ text: kind(c.prompt), costUsd: 0.01 })) }]);
  const [line] = t.o.medium.journal.read({ cell: "thinker", step: "measure" });
  assert.match(line!.note!, /sort.*m 2 of 2/);
  assert.equal(line!.costUsd, 0.02);
  assert.equal(runsInLastHour(t.o.medium.journal, "thinker", t.o.medium.clock.now()), before);
  assert.ok(existsSync(join(t.o.root, "out", "cells", "thinker", "measured", "sort.json")));
  t.o.cleanup();
});

test("what a trial must not do twice, it refuses to do once", async () => {
  const t = await answered(1);
  const m = [{ name: "m", port: model(() => ({ text: "x", costUsd: 0 })) }];
  await assert.rejects(trial({ ...t, toml: thinker(`${ai("sort")}mcp_tools = ["mcp__tracker__createIssue"]\n`) }, m), /outside services/);
  await assert.rejects(trial({ ...t, toml: thinker(code("sort")) }, m), /asks no model/);
  await assert.rejects(trial(t, m, { cases: [] }), /no questions/);
  t.o.cleanup();
});
