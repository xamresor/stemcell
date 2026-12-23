// What a run cost, when the answer is not one number (2026-12-23, the idea is AgentRun's caps).
//
// Before this every error gave the money back, so a call that ran for three minutes and was cut had cost nothing; an
// answer that came out dearer than its cap was thrown away and bought again, up to five times; and the cap "per run"
// was a cap per model step.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ModelFailure } from "@stem-cell/medium";
import { ai, code, model, organism, thinker } from "./fixture.js";

const near = (a: number, b: number, why?: string): void => assert.ok(Math.abs(a - b) < 1e-9, `${why ?? ""} ${a} is not ${b}`);

test("a call that was cut keeps its cap taken, and the run says that nobody knows the price", async () => {
  for (const cut of [new ModelFailure("model call to claude timed out after 180000 ms"), new Error("socket hang up")]) {
    const o = organism();
    o.write("thinker", thinker(ai("think"), { cap: 0.5 }));
    const cell = await o.open("thinker", { model: model(() => { throw cut; }) });
    o.ask(cell, "a");
    const [r] = await cell.pump();
    assert.equal(r!.status, "failed");
    assert.deepEqual([r!.costUsd, r!.countedUsd], [0, 0.5]);
    assert.equal(o.medium.budget.assumed(), 0.5);
    assert.equal(o.medium.journal.read({ step: "think" })[0]!.countedUsd, 0.5);
    assert.match(readFileSync(r!.recordPath!, "utf8"), /^counted_usd: 0\.5$/m);
    o.cleanup();
  }
});

test("a call that never started gives the money back", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think")));
  const cell = await o.open("thinker", { model: model(() => { throw new ModelFailure("claude exited 1: unknown option", { costUsd: 0 }); }) });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "failed");
  assert.equal(r!.countedUsd, undefined);
  near(o.medium.budget.remaining(), 10);
  o.cleanup();
});

test("a failed call that named its price is written down, in the ledger and next to the step that failed", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think")));
  const cell = await o.open("thinker", { model: model(() => { throw new ModelFailure("the answer broke off", { costUsd: 0.21 }); }) });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.costUsd, 0.21);
  assert.equal(o.medium.budget.spent(), 0.21);
  assert.equal(o.medium.journal.read({ step: "think" })[0]!.costUsd, 0.21);
  o.cleanup();
});

test("a subscription is not free and not unknown: the journal says who paid and how much work it was", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think")));
  const cell = await o.open("thinker", { model: model(() => ({ text: "x", costUsd: 0, onPlan: true, tokens: { input: 900, output: 12 } })) });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.onPlan, true);
  const line = o.medium.journal.read({ step: "think" })[0]!;
  assert.deepEqual([line.costUsd, line.onPlan, line.tokens], [0, true, { input: 900, output: 12 }]);
  near(o.medium.budget.remaining(), 10);
  o.cleanup();
});

test("an answer without a price is used, and counts at the cap", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think"), { cap: 0.4 }));
  const cell = await o.open("thinker", { model: model(() => ({ text: "x" })) });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, r!.costUsd, r!.countedUsd], ["ok", 0, 0.4]);
  o.cleanup();
});

test("an answer dearer than its cap is kept: buying it again would not make it cheaper", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think"), { cap: 0.5 }));
  const asked = model(() => ({ text: "x", costUsd: 0.9 }));
  const cell = await o.open("thinker", { model: asked });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, r!.costUsd, asked.calls.length], ["ok", 0.9, 1]);
  assert.equal(o.medium.budget.spent(), 0.9);
  const codes = o.medium.journal.readRaw().filter((e) => e.kind === "dtc");
  assert.deepEqual(codes.map((e) => e.code), ["S0-budget-exceeded"], "and it is not silent: the ceiling did not hold");
  o.cleanup();
});

test("the cap is for the whole run: the second model step gets what the first one left", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("first") + ai("second"), { cap: 1 }));
  const asked = model((_c, n) => ({ text: "x", costUsd: n === 1 ? 0.7 : 0.1 }));
  const cell = await o.open("thinker", { model: asked });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "ok");
  near(asked.calls[0]!.capUsd, 1);
  near(asked.calls[1]!.capUsd, 0.3);
  o.cleanup();
});

test("a run that used up its cap goes to a person with the number to change, and does not start again by itself", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("first") + ai("second"), { cap: 1 }));
  const asked = model(() => ({ text: "x", costUsd: 1 }));
  const cell = await o.open("thinker", { model: asked });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "needs_human");
  assert.match(r!.error!, /"second".*\$1\.00.*max_usd_per_run/s);
  assert.equal(asked.calls.length, 1);
  assert.equal(o.medium.delivery.depth("thinker"), 0);
  o.cleanup();
});

test("a call that a crash cut off is counted by whoever takes the message over; on a subscription nothing is", async () => {
  for (const onPlan of [false, true]) {
    const o = organism();
    o.write("thinker", thinker(ai("think"), { cap: 0.5 }));
    const dead = await o.open("thinker", { model: model(() => new Promise(() => {}), { onPlan }) });
    o.ask(dead, "a");
    void dead.pump();
    await new Promise((done) => setImmediate(done));
    o.medium.clock.advance(20 * 60_000);

    const heir = await o.open("thinker", { model: model(() => ({ text: "x", costUsd: onPlan ? 0 : 0.03 }), { onPlan }) });
    const [r] = await heir.pump();
    assert.equal(r!.status, "ok");
    assert.equal(r!.countedUsd, undefined, "this run knows its own price");
    assert.equal(o.medium.budget.assumed(), onPlan ? 0 : 0.5, "and the ledger does not forget the call that died");
    o.cleanup();
  }
});

test("a step sees what the run cost, and what is only counted", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think") + code("tell"), { cap: 0.4 }), { "steps/tell.mjs": "export default async (ctx) => ({ output: { spent: ctx.spent, counted: ctx.counted } });" });
  const seen: unknown[] = [];
  const cell = await o.open("thinker", { model: model(() => ({ text: "x" })) }, { loadModule: async (p) => { const m = (await import(p)) as { default: (c: unknown) => Promise<{ output: unknown }> }; return async (ctx: unknown) => { const r = await m.default(ctx); seen.push(r.output); return r as { output: unknown }; }; } });
  o.ask(cell, "a");
  await cell.pump();
  assert.deepEqual(seen, [{ spent: 0, counted: 0.4 }]);
  o.cleanup();
});
