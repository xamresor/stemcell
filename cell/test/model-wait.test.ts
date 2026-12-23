// "Not now" from the model's provider (2026-12-23). A spent plan, an overloaded server or a dead login used to be a
// failed attempt, and five attempts take a quarter of a minute: by the evening, when the plan had come back, the work
// was among the dead letters.
import test from "node:test";
import assert from "node:assert/strict";
import { ModelFailure } from "@stem-cell/medium";
import { humanInbox } from "../src/projections.js";
import { ai, code, model, organism, thinker } from "./fixture.js";

const MINUTE = 60_000;
const spentPlan = (): never => {
  throw new ModelFailure("codex reported an error: You've hit your usage limit. Try again at 3:05 PM.", { costUsd: 0, onPlan: true, retryAfterMs: 15 * MINUTE });
};

test("a spent plan makes the work wait: no attempt is used, a person is told once, and it goes on by itself", async () => {
  const o = organism();
  o.write("thinker", thinker(code("prepare") + ai("think")), { "steps/prepare.mjs": "export default async () => ({ output: {} });" });
  let open = false;
  const asked = model(() => (open ? { text: "x", costUsd: 0, onPlan: true } : spentPlan()));
  const cell = await o.open("thinker", { model: asked });
  for (const k of ["a", "b", "c"]) o.ask(cell, k);
  const done: string[] = [];
  const minute = async (): Promise<void> => {
    for (const r of await cell.pump(10)) if (r.status === "ok") done.push(r.runId);
    o.medium.clock.advance(MINUTE);
  };

  for (let i = 0; i < 180; i++) await minute();
  assert.ok(asked.calls.length >= 11 && asked.calls.length <= 13, `one question in fifteen minutes, not ${asked.calls.length} in three hours`);
  const inbox = humanInbox(o.medium.journal);
  assert.equal(inbox.length, 1, "told once, not at every new try");
  assert.match(inbox[0]!.note!, /Try again at 3:05 PM.*goes on by itself/s);
  const prepared = o.medium.journal.read({ cell: "thinker", step: "prepare" }).length;
  assert.ok(prepared <= 3 * 13, "the steps before the model are not repeated every minute");

  open = true;
  for (let i = 0; i < 20; i++) await minute();
  assert.deepEqual(done.sort(), ["a", "b", "c"]);
  assert.equal(o.medium.delivery.deadCount("thinker"), 0);
  assert.deepEqual(humanInbox(o.medium.journal), [], "and the question closes itself");
  o.cleanup();
});

test("another worker, in another process, does not ask a model that has just said no", async () => {
  const o = organism();
  for (const name of ["one", "two"]) o.write(name, thinker(ai("think"), { name }));
  const asked = model(spentPlan);
  const one = await o.open("one", { model: asked });
  const two = await o.open("two", { model: asked });
  o.ask(one, "a");
  o.ask(two, "b");
  assert.equal((await one.pump())[0]!.deferred, true);
  const [r] = await two.pump();
  assert.equal(r!.deferred, true);
  assert.match(r!.error!, /usage limit/, "and it can say why");
  assert.equal(asked.calls.length, 1);
  o.cleanup();
});

test("a worker on another model does not wait with them", async () => {
  const o = organism();
  o.write("one", thinker(ai("think"), { name: "one" }));
  o.write("two", thinker(ai("think"), { name: "two" }), {}, { model: "small" });
  const asked = model((c) => (c.model === "small" ? { text: "x", costUsd: 0 } : spentPlan()));
  const one = await o.open("one", { model: asked });
  const two = await o.open("two", { model: asked });
  o.ask(one, "a");
  o.ask(two, "b");
  await one.pump();
  assert.equal((await two.pump())[0]!.status, "ok");
  assert.equal(humanInbox(o.medium.journal).length, 1, "its answer says nothing about the other model");
  o.cleanup();
});

// The way this could do harm: one message the provider always refuses would hold up everybody, for ever.
test("a message that alone is refused while the model answers the others fails by itself, and does not hold them up", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think", "{{input.text}}")));
  const cell = await o.open("thinker", {
    model: model((c) => {
      if (c.prompt === "too much") throw new ModelFailure("429 rate limit", { costUsd: 0, retryAfterMs: 2 * MINUTE });
      return { text: "x", costUsd: 0 };
    }),
  });
  o.ask(cell, "bad", { text: "too much" });
  let slowest = 0;
  for (let i = 0; i < 40; i++) {
    o.ask(cell, `good-${i}`, { text: "fine" });
    let waited = 0;
    while (!(await cell.pump(10)).some((r) => r.runId === `good-${i}` && r.status === "ok")) {
      o.medium.clock.advance(MINUTE);
      waited++;
      assert.ok(waited < 10, `good-${i} is stuck behind the bad one`);
    }
    slowest = Math.max(slowest, waited);
    o.medium.clock.advance(MINUTE);
  }
  assert.ok(slowest <= 3, `${slowest} minutes`);
  assert.equal(o.medium.delivery.deadCount("thinker"), 1, "a person sees it among the dead letters");
  o.cleanup();
});

test("the money of a refused call is free at once", async () => {
  const o = organism(1);
  o.write("thinker", thinker(ai("think"), { cap: 1 }));
  const cell = await o.open("thinker", { model: model(spentPlan) });
  o.ask(cell, "a");
  await cell.pump();
  assert.equal(o.medium.budget.remaining(), 1);
  o.cleanup();
});
