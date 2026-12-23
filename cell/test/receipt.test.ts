// The receipt of an outside action (2026-12-23): one file that answers "why did my customer get this letter?".
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { MemoryProgress, ToolFailure, type ToolAnswer } from "@stem-cell/medium";
import { readReceipts, receiptsDir } from "../src/receipt.js";
import { StaticRegistry } from "../src/registry.js";
import { organism } from "./fixture.js";

const worker = (name: string, consumes: string[], produces: string[], steps: string, head = ""): string => `
name = "${name}"
domain = "demo"
workflow = "${name}"
consumes = ${JSON.stringify(consumes)}
produces = ${JSON.stringify(produces)}
needs = ["delivery", "journal", "clock"]
${head}
${steps}`;
const code = (name: string, more = ""): string => `
[[steps]]
name = "${name}"
executor = "code"
module = "steps/${name}.mjs"
${more}`;
const SENDS = 'effects = ["external.send"]';
const pass = (type: string, more = ""): string => `export default async (ctx) => ({ output: { emit: { type: "${type}", payload: { ...ctx.input${more} } } }, costUsd: 0.01 });\n`;

/** writer → desk → (a person answers in another story) → desk → sender */
async function firm() {
  const f = organism();
  const wires: [string, string[], string[]][] = [
    ["writer", ["task.demo.asked"], ["task.demo.letter"]],
    ["desk", ["task.demo.letter", "task.human.decided"], ["task.demo.question", "task.demo.send"]],
    ["person", ["task.demo.question", "task.demo.pressed"], ["task.human.decided"]],
    ["sender", ["task.demo.send"], []],
  ];
  f.write("writer", worker("writer", wires[0]![1], wires[0]![2], code("write")), { "steps/write.mjs": pass("task.demo.letter") });
  f.write("desk", worker("desk", wires[1]![1], wires[1]![2], code("desk")), {
    "steps/desk.mjs": `export default async (ctx) => ({ output: { emit: ctx.type === "task.demo.letter"
      ? { type: "task.demo.question", payload: { ...ctx.input, trace: ctx.trace } }
      : { type: "task.demo.send", payload: { to: ctx.input.to, text: ctx.input.text, approved: { by: ctx.input.by, at: "2026-12-23T14:05:00.000Z", run: ctx.input.forged ?? ctx.cause } } } } });\n`,
  });
  f.write("person", worker("person", wires[2]![1], wires[2]![2], code("hear")), {
    "steps/hear.mjs": `import { existsSync, readFileSync, writeFileSync } from "node:fs";
export default async (ctx) => {
  const file = ctx.paths.cellOut + "/question.json";
  if (ctx.type === "task.demo.question") { writeFileSync(file, JSON.stringify(ctx.input)); return { output: { emit: [] } }; }
  const q = JSON.parse(readFileSync(file, "utf8"));
  return { output: { emit: { type: "task.human.decided", payload: { ...q, ...ctx.input }, trace: q.trace } } };
};\n`,
  });
  f.write("sender", worker("sender", wires[3]![1], wires[3]![2], code("send", "once = true"), SENDS), {
    "steps/send.mjs": `export default async (ctx) => ({ output: {}, did: { what: "mail", to: ctx.input.to, content: ctx.input.text } });\n`,
  });
  const registry = new StaticRegistry(wires.map(([name, consumes, produces]) => ({ name, domain: "demo", workflow: name, consumes, produces, cell_contract_version: 1 })));
  const progress = new MemoryProgress(f.medium.clock);
  const cells = Object.fromEntries(await Promise.all(wires.map(async ([name]) => [name, await f.open(name, { progress }, { registry, grants: ["external.send"] })] as const)));
  return { f, cells, receipts: () => readReceipts(f.root) };
}

test("a receipt names the words, the person who allowed them, and every run that led there", async () => {
  const { f, cells, receipts } = await firm();
  await cells.writer!.invoke({ to: "anna@example.com", text: "Dear Anna, the key is sk-ant-0123456789abcdefghijklmn" }, { type: "task.demo.asked", idempotencyKey: "a" });
  await cells.desk!.pump();
  await cells.person!.pump();
  f.medium.clock.advance(3_600_000);
  const heard = await cells.person!.invoke({ by: "roman" }, { type: "task.demo.pressed", idempotencyKey: "press" });
  await cells.desk!.pump();
  const sent = (await cells.sender!.pump())[0]!;
  assert.equal(sent.status, "ok", sent.error ?? "");
  const [r, ...more] = receipts();
  assert.equal(more.length, 0);
  assert.deepEqual(r!.deed, { what: "mail", to: "anna@example.com", content: "Dear Anna, the key is [hidden]" });
  assert.deepEqual(r!.approved, { by: "roman", at: "2026-12-23T14:05:00.000Z", cell: "person", run: heard.runId });
  assert.deepEqual(r!.story.map((s) => s.cell), ["writer", "desk", "person", "desk", "sender"], "over the answer, and back to where the question came from");
  assert.equal(r!.story[0]!.type, "task.demo.asked");
  assert.equal(r!.cost.costUsd, 0.01);
  assert.equal(r!.trust!.level, "low");
  assert.deepEqual(sent.evidence, [`${receiptsDir(f.root)}/${r!.at.slice(0, 10)}-${r!.id}.json`]);
  f.cleanup();
});

test("a claim that no run of the story confirms is said to be one", async () => {
  const { f, cells, receipts } = await firm();
  await cells.sender!.invoke({ to: "x", text: "y", approved: { by: "roman", run: "made-up" } }, { idempotencyKey: "a" });
  assert.deepEqual(receipts()[0]!.approved, { by: "roman", note: "the message says so, and no run of this story confirms it" });
  await cells.sender!.invoke({ to: "x", text: "y" }, { idempotencyKey: "b" });
  assert.equal(receipts().filter((r) => r.approved === undefined).length, 1, "where nobody claimed anything, nothing is claimed");
  f.cleanup();
});

test("a run of the story that heard nobody confirms nothing, and a rule is named as a rule", async () => {
  const { f, cells, receipts } = await firm();
  const wrote = await cells.writer!.invoke({ to: "x", text: "y" }, { type: "task.demo.asked", idempotencyKey: "a" });
  await cells.desk!.pump();
  await cells.person!.pump();
  await cells.person!.invoke({ by: "roman", forged: wrote.runId }, { type: "task.demo.pressed", idempotencyKey: "press" });
  await cells.desk!.pump();
  await cells.sender!.pump();
  const [r] = receipts();
  assert.ok(r!.story.some((s) => s.run === wrote.runId), "the run that is named is there");
  assert.match((r!.approved as { note: string }).note, /no run of this story confirms it/);
  await cells.sender!.invoke({ to: "x", text: "by rule", approved: { rule: "customers: ask is never" } }, { idempotencyKey: "b" });
  assert.deepEqual(receipts().find((x) => x.deed.content === "by rule")!.approved, { rule: "customers: ask is never" });
  f.cleanup();
});

test("a step that acts and says nothing gets a receipt that says so; one that only tells the owner gets none", async () => {
  const f = organism();
  f.write("silent", worker("silent", ["task.demo.asked"], [], code("go", "once = true"), SENDS), { "steps/go.mjs": `export default async (ctx) => ({ output: {}, ...(ctx.input.own ? { did: [] } : {}) });\n` });
  const cell = await f.open("silent", { progress: new MemoryProgress(f.medium.clock) }, { grants: ["external.send"] });
  await cell.invoke({ own: true }, { idempotencyKey: "own" });
  assert.ok(!existsSync(receiptsDir(f.root)));
  await cell.invoke({ price: 5 }, { idempotencyKey: "a" });
  assert.deepEqual(readReceipts(f.root)[0]!.deed, { what: "task.demo.asked", to: "?", content: { price: 5 } });
  f.cleanup();
});

test("the same action is one receipt, also when the process died before it was written", async () => {
  const f = organism();
  f.write("sender", worker("sender", ["task.demo.asked"], [], `${code("send", "once = true")}${code("after")}`, SENDS), {
    "steps/send.mjs": `export default async (ctx) => ({ output: {}, did: [{ what: "mail", to: "a" }, { what: "mail", to: "b" }] });\n`,
    "steps/after.mjs": `import { existsSync, writeFileSync } from "node:fs";\nexport default async (ctx) => { const f = ctx.paths.cellOut + "/tried"; if (existsSync(f)) return { output: {} }; writeFileSync(f, "1"); throw new Error("no luck"); };\n`,
  });
  const cell = await f.open("sender", { progress: new MemoryProgress(f.medium.clock) }, { grants: ["external.send"] });
  f.ask(cell, "a");
  assert.equal((await cell.pump())[0]!.status, "failed");
  assert.equal(readdirSync(receiptsDir(f.root)).length, 2, "what has left is a fact, however the run ends");
  rmSync(receiptsDir(f.root), { recursive: true });
  f.medium.clock.advance(60_000);
  assert.equal((await cell.pump())[0]!.status, "ok");
  assert.deepEqual(readReceipts(f.root).map((r) => r.deed.to).sort(), ["a", "b"]);
  f.cleanup();
});

test("a tool that acts leaves a receipt with what it was given, and one that only looks leaves none", async () => {
  const f = organism();
  const step = (name: string, once: boolean): string => `
[[steps]]
name = "${name}"
executor = "tool"
server = "github"
tool = "${name}"
args = { body = "{{input.text}}" }
once = ${once}
`;
  f.write("asker", worker("asker", ["task.demo.asked"], [], step("find", false) + step("comment", true), SENDS).replace('"clock"]', '"clock", "tools"]'));
  const tools = { call: async (c: { tool: string }): Promise<ToolAnswer> => { if (c.tool === "refuse") throw new ToolFailure("no", "refused"); return { text: "done" }; } };
  const cell = await f.open("asker", { tools, progress: new MemoryProgress(f.medium.clock) }, { grants: ["external.send"] });
  const r = await cell.invoke({ text: "hello" }, { idempotencyKey: "a" });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(readReceipts(f.root).map((x) => x.deed), [{ what: "github/comment", to: "github", content: { body: "hello" } }]);
  f.cleanup();
});
