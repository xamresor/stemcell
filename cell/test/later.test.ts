// "Come back in a day" (2026-12-23): a message that waits for its time, and a story that goes on after it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StaticRegistry } from "../src/registry.js";
import { runLines } from "../src/run-line.js";
import { organism } from "./fixture.js";

const HOUR = 3_600_000;
const MANIFEST = `
name = "patient"
domain = "demo"
workflow = "patient"
consumes = ["task.demo.asked", "task.demo.look_again", "task.demo.answered"]
produces = ["task.demo.look_again", "task.demo.done"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "go"
executor = "code"
module = "steps/go.mjs"
`;
const GO = `import { appendFileSync } from "node:fs";
export default async (ctx) => {
  appendFileSync(ctx.paths.cellOut + "/seen", JSON.stringify({ type: ctx.type, trace: ctx.trace, source: ctx.source, cause: ctx.cause ?? null, hurry: ctx.hurry() }) + "\\n");
  return { output: { emit: ctx.input.emit ?? [] } };
};
`;

async function patient() {
  const f = organism();
  f.write("patient", MANIFEST, { "steps/go.mjs": GO });
  const registry = new StaticRegistry([
    { name: "patient", domain: "demo", workflow: "patient", consumes: ["task.demo.asked", "task.demo.look_again", "task.demo.answered"], produces: ["task.demo.look_again", "task.demo.done"], cell_contract_version: 1 },
    { name: "listener", domain: "demo", workflow: "listen", consumes: ["task.demo.done"], produces: [], cell_contract_version: 1 },
  ]);
  const cell = await f.open("patient", {}, { registry });
  const seen = () => readFileSync(join(cell.paths.cellOut, "seen"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { f, cell, seen };
}

test("what a worker sends itself for now would be lost, so it is a mistake of the step and nothing is sent", async () => {
  const { f, cell } = await patient();
  const lost = await cell.invoke({ emit: [{ type: "task.demo.done" }, { type: "task.demo.look_again" }] }, { type: "task.demo.asked", idempotencyKey: "lost" });
  assert.deepEqual([lost.status, lost.emitted, f.medium.delivery.depth("listener")], ["failed", [], 0]);
  assert.match(lost.error!, /sends "task\.demo\.look_again" to nobody but itself, and that arrives only with after_ms/);
  f.cleanup();
});

test("a worker may send itself something for later", async () => {
  const { f, cell, seen } = await patient();
  const first = await cell.invoke({ emit: { type: "task.demo.look_again", idempotency_key: "tomorrow", after_ms: 24 * HOUR } }, { type: "task.demo.asked", idempotencyKey: "a" });
  assert.deepEqual(first.emitted.map((e) => e.delivered), [["patient"]]);
  assert.deepEqual(await cell.pump(5), [], "it is not due yet, and it costs nothing");
  assert.equal(f.medium.delivery.depth("patient"), 0);
  f.medium.clock.advance(24 * HOUR);
  const later = await cell.pump(5);
  assert.deepEqual(later.map((r) => r.status), ["ok"]);
  const [asked, again] = seen();
  assert.deepEqual([again!.type, again!.trace, again!.source, again!.cause], ["task.demo.look_again", asked!.trace, "patient", first.runId], "the same story, and who began it is known");
  f.cleanup();
});

test("another worker gets it at its time as well, and a wrong time is a mistake of the step", async () => {
  const { f, cell } = await patient();
  await cell.invoke({ emit: { type: "task.demo.done", after_ms: 5 * 60_000 } }, { type: "task.demo.asked", idempotencyKey: "a" });
  assert.deepEqual([f.medium.delivery.ready(), f.medium.delivery.waiting("listener").count], [[], 1]);
  f.medium.clock.advance(5 * 60_000);
  assert.deepEqual(f.medium.delivery.ready(), ["listener"]);
  const wrong = await cell.invoke({ emit: { type: "task.demo.done", after_ms: "tomorrow" } }, { type: "task.demo.asked", idempotencyKey: "b" });
  assert.equal(wrong.status, "failed");
  assert.match(wrong.error!, /should wait "tomorrow", and after_ms is a number of milliseconds/);
  f.cleanup();
});

test("an answer goes on with the story of its question, and with no story that the worker never saw", async () => {
  const { f, cell, seen } = await patient();
  await cell.invoke({}, { type: "task.demo.asked", idempotencyKey: "question" });
  const story = seen()[0]!.trace as string;
  const announce = async (key: string, trace: string): Promise<string> => {
    await cell.invoke({ emit: { type: "task.demo.done", idempotency_key: key, trace } }, { type: "task.demo.answered", idempotencyKey: key });
    const claimed = f.medium.delivery.claimNext("listener", key)!;
    return (JSON.parse(claimed.body) as { contextId: string }).contextId;
  };
  assert.equal(await announce("answer", story), story);
  const own = runLines(f.medium.journal).at(-1)!.trace;
  assert.notEqual(own, story);
  assert.notEqual(await announce("forged", "somebody-elses"), "somebody-elses");
  f.cleanup();
});

test("a step that only listens can see that somebody waits", async () => {
  const { f, cell, seen } = await patient();
  await cell.invoke({}, { type: "task.demo.asked", idempotencyKey: "alone" });
  f.ask(cell, "next");
  f.ask(cell, "one more");
  await cell.pump(2);
  assert.deepEqual(seen().map((s) => s.hurry), [false, true, false]);
  f.cleanup();
});
