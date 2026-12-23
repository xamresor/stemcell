// A run that was cut goes on instead of starting again (2026-12-23, the idea is AgentRun's journal of calls).
//
// Measured before: a process killed after the model had answered, then another one took the message over: the model was
// asked twice and paid twice. The answer was the expensive part and nothing had kept it.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryProgress } from "@stem-cell/medium";
import type { StepContext, StepResult } from "../src/steps.js";
import { ai, code, model, organism, thinker, type Organism } from "./fixture.js";

type Do = (ctx: StepContext) => StepResult | Promise<StepResult>;
/** code steps written as functions of the test: `steps/<name>.mjs` is `steps[name]` */
const loading = (steps: Record<string, Do>) => ({ loadModule: async (path: string) => async (ctx: StepContext) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx) });

const never = (): Promise<never> => new Promise(() => {});
const turn = (): Promise<void> => new Promise((done) => setImmediate(done));

/** Run `cell` until it hangs in its last step, and let its lease run out: that is what a killed process leaves. */
async function dies(o: Organism, cell: Awaited<ReturnType<Organism["open"]>>): Promise<void> {
  void cell.pump();
  for (let i = 0; i < 20; i++) await turn();
  o.medium.clock.advance(10 * 60_000);
}

const FLOW = code("fetch") + ai("think", "about {{state.fetch.page}}") + code("write");

test("the model's answer outlives the process that asked for it", async () => {
  const o = organism();
  o.write("thinker", thinker(FLOW));
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model(() => ({ text: "the answer", costUsd: 0.4 }));
  let fetched = 0;
  const fetch: Do = () => ({ output: { page: `page ${++fetched}` } });
  await dies(o, await fresh(o, { fetch, write: never }));

  const wrote: unknown[] = [];
  const heir = await fresh(o, { fetch, write: (ctx) => { wrote.push([ctx.state.think, ctx.spent]); return { output: {} }; } });
  const [r] = await heir.pump();
  assert.equal(r!.status, "ok");
  assert.equal(asked.calls.length, 1, "asked once, paid once");
  assert.equal(fetched, 1);
  assert.deepEqual(wrote, [[{ text: "the answer" }, 0.4]], "and the step after it sees the answer and what it cost");
  assert.equal(r!.costUsd, 0, "this run paid nothing itself");
  const think = o.medium.journal.read({ step: "think" });
  assert.deepEqual(think.map((e) => [e.costUsd, e.replayed ?? false]), [[0.4, false], [undefined, true]], "the journal says which one was paid");
  assert.deepEqual(progress.read("thinker", "a"), [], "nothing is kept of a message that is done");
  o.cleanup();

  function fresh(org: Organism, steps: Record<string, Do>) {
    return org.open("thinker", { model: asked, progress }, loading(steps)).then((cell) => {
      if (!org.medium.delivery.depth("thinker")) org.ask(cell, "a");
      return cell;
    });
  }
});

/** One message whose first copy dies in `write`; then `change` happens; then a second copy finishes. How often was the model asked? */
async function askedAfter(change: (o: Organism) => void | Promise<void>, over: { fetch?: Do; config?: unknown } = {}): Promise<number> {
  const o = organism();
  o.write("thinker", thinker(FLOW), {}, over.config ?? {});
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model(() => ({ text: "x", costUsd: 0.1 }));
  const fetch = over.fetch ?? ((): StepResult => ({ output: { page: "p" } }));
  const first = await o.open("thinker", { model: asked, progress }, loading({ fetch, write: never }));
  o.ask(first, "a");
  await dies(o, first);
  await change(o);
  const heir = await o.open("thinker", { model: asked, progress }, loading({ fetch, write: () => ({ output: {} }) }));
  assert.equal((await heir.pump())[0]!.status, "ok");
  o.cleanup();
  return asked.calls.length;
}

test("a changed worker, setting or step starts again: an old answer to a new question is not an answer", async () => {
  assert.equal(await askedAfter(() => {}), 1);
  assert.equal(await askedAfter((o) => o.write("thinker", thinker(FLOW.replace("about", "briefly about")))), 2);
  assert.equal(await askedAfter((o) => writeFileSync(join(o.root, "genome", "thinker", "config.json"), '{"tone":"dry"}')), 2);
  assert.equal(await askedAfter((o) => writeFileSync(join(o.root, "genome", "thinker", "steps", "shared.mjs"), "export const v = 2;")), 2);
});

test("what is more than a day old is fetched again", async () => {
  assert.equal(await askedAfter((o) => o.medium.clock.advance(25 * 3_600_000)), 2);
});

test("a file a step left behind must still be there, or the step runs again; the same page needs no new answer", async () => {
  let file = "";
  let fetched = 0;
  const fetch = (page: () => string): Do => (ctx) => {
    fetched++;
    file = join(ctx.paths.cellOut, "page.html");
    writeFileSync(file, "x");
    return { output: { page: page() }, evidence: [file] };
  };
  assert.deepEqual([await askedAfter(() => {}, { fetch: fetch(() => "p") }), fetched], [1, 1]);
  assert.deepEqual([await askedAfter(() => rmSync(file), { fetch: fetch(() => "p") }), fetched], [1, 3]);
  assert.deepEqual([await askedAfter(() => rmSync(file), { fetch: fetch(() => `page ${fetched}`) }), fetched], [2, 5]);
});

test("a step that changed an earlier output on its way runs again, so that the change is there", async () => {
  const o = organism();
  o.write("thinker", thinker(code("list") + code("grow") + ai("think") + code("write")));
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model(() => ({ text: "x", costUsd: 0.1 }));
  const list: Do = () => ({ output: { items: ["a"] } });
  const grow: Do = (ctx) => { (ctx.state.list as { items: string[] }).items.push("b"); return { output: {} }; };
  const first = await o.open("thinker", { model: asked, progress }, loading({ list, grow, write: never }));
  o.ask(first, "a");
  await dies(o, first);
  let seen: unknown;
  const heir = await o.open("thinker", { model: asked, progress }, loading({ list, grow, write: (ctx) => { seen = ctx.state.list; return { output: {} }; } }));
  await heir.pump();
  assert.deepEqual(seen, { items: ["a", "b"] });
  assert.equal(asked.calls.length, 1);
  o.cleanup();
});

test("an answer that is more than plain data is not kept: read back, it would be something else", async () => {
  assert.equal(await askedAfter(() => {}, { fetch: () => ({ output: { page: "p", seen: new Map([["a", 1]]) } }) }), 2);
  assert.equal(await askedAfter(() => {}, { fetch: () => ({ output: { page: "p", at: new Date(0) } }) }), 2);
  assert.equal(await askedAfter(() => {}, { fetch: () => ({ output: { page: "p", nothing: undefined, list: [1, null, "x"] } }) }), 1);
});

test("a run that failed starts from the first step: the kept answer may be what broke it", async () => {
  const o = organism();
  o.write("thinker", thinker(FLOW));
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model((_c, n) => ({ text: n === 1 ? "nonsense" : "good", costUsd: 0.1 }));
  const write: Do = (ctx) => {
    if ((ctx.state.think as { text: string }).text === "nonsense") throw new Error("cannot use this");
    return { output: {} };
  };
  const cell = await o.open("thinker", { model: asked, progress }, loading({ fetch: () => ({ output: { page: "p" } }), write }));
  o.ask(cell, "a");
  assert.equal((await cell.pump())[0]!.status, "failed");
  o.medium.clock.advance(60_000);
  assert.equal((await cell.pump())[0]!.status, "ok");
  assert.equal(asked.calls.length, 2);
  o.cleanup();
});

test("work that waited for money goes on from where it stopped", async () => {
  const o = organism(0.1);
  o.write("thinker", thinker(FLOW));
  const progress = new MemoryProgress(o.medium.clock);
  let fetched = 0;
  const cell = await o.open("thinker", { model: model(() => ({ text: "x", costUsd: 0.1 })), progress }, loading({ fetch: () => ({ output: { page: ++fetched } }), write: () => ({ output: {} }) }));
  o.ask(cell, "a");
  assert.equal((await cell.pump())[0]!.deferred, true);
  o.medium.clock.advance(3_600_000);
  o.medium.budget.setLimit(5);
  assert.equal((await cell.pump())[0]!.status, "ok");
  assert.equal(fetched, 1);
  o.cleanup();
});

test("a run that goes on keeps its name, so a folder named after it is still its folder", async () => {
  const o = organism();
  o.write("thinker", thinker(FLOW));
  const progress = new MemoryProgress(o.medium.clock);
  const names: string[] = [];
  const steps = (write: Do) => loading({ fetch: (ctx) => { names.push(ctx.runId); return { output: { page: "p" } }; }, write });
  const asked = model(() => ({ text: "x", costUsd: 0 }));
  const first = await o.open("thinker", { model: asked, progress }, steps(never));
  o.ask(first, "a");
  await dies(o, first);
  const heir = await o.open("thinker", { model: asked, progress }, steps((ctx) => { names.push(ctx.runId); return { output: {} }; }));
  const [r] = await heir.pump();
  assert.deepEqual([...names, r!.runId], ["a", "a", "a"]);
  o.cleanup();
});

test("the label of what was read is kept with the answer", async () => {
  const o = organism();
  o.write("thinker", thinker(FLOW));
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model(() => ({ text: "x", costUsd: 0 }));
  const fetch: Do = () => ({ output: { page: "p" }, trust: { level: "quarantined", reasons: ["a stranger's page"] } });
  const first = await o.open("thinker", { model: asked, progress }, loading({ fetch, write: never }));
  o.ask(first, "a");
  await dies(o, first);
  let seen: string | undefined;
  const heir = await o.open("thinker", { model: asked, progress }, loading({ fetch, write: (ctx) => { seen = ctx.trust?.level; return { output: {} }; } }));
  await heir.pump();
  assert.equal(seen, "quarantined");
  o.cleanup();
});

test("a copy that lost its message stops before it pays, and leaves the other copy's work alone", async () => {
  const o = organism();
  o.write("thinker", thinker(code("fetch") + ai("think") + code("write")));
  const progress = new MemoryProgress(o.medium.clock);
  let wake = (): void => {};
  const slow = model(() => ({ text: "from the slow one", costUsd: 0.1 }));
  const first = await o.open("thinker", { model: slow, progress }, loading({ fetch: () => new Promise((done) => { wake = () => done({ output: { page: "old" } }); }), write: () => ({ output: {} }) }));
  o.ask(first, "a");
  const slept = first.pump();
  for (let i = 0; i < 20; i++) await turn();
  o.medium.clock.advance(10 * 60_000);

  const second = await o.open("thinker", { model: model(() => ({ text: "x", costUsd: 0.1 })), progress }, loading({ fetch: () => ({ output: { page: "new" } }), write: never }));
  void second.pump();
  for (let i = 0; i < 20; i++) await turn();
  const kept = progress.read("thinker", "a").length;
  wake();
  const [r] = await slept;
  assert.equal(r!.staleClaim, true);
  assert.equal(slow.calls.length, 0, "the laptop slept for ten minutes; somebody else is already paying");
  assert.ok(kept > 0);
  assert.equal(progress.read("thinker", "a").length, kept);
  o.cleanup();
});
