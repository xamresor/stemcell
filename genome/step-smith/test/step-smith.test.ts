// From the answers of a model to code that gives them (2026-12-23), with a model that is a function: what a real one
// writes is another question, and the engine's exam is there for it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, MemoryDelivery, MemoryJournal, fixedClock, type ModelCall, type ModelPort, type PurePort } from "@stem-cell/medium";
import { Cell, learnedOf, makeEnvelope, type EffectClass } from "@stem-cell/cell";

const SMITH = dirname(dirname(fileURLToPath(import.meta.url)));
const GRANTS: EffectClass[] = ["territory.write", "corpus.egress"];
const THINKER = `
name = "thinker"
domain = "demo"
workflow = "think"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 50
max_runs_per_hour = 1000
needs = ["delivery", "journal", "budget", "clock", "model"]

[budget]
max_usd_per_run = 1

[[steps]]
name = "sort"
executor = "ai"
prompt = "Keep or drop? {{input.text}}"
[steps.compare]
format = "json"
equal = ["fit"]
`;
const CODE = 'Here:\n=== file: step.mjs ===\nexport default ({ input }) => ({ fit: input.text.includes("yes") ? "keep" : "drop" });\n=== end ===\n';

/** The jail itself is tried in cell/test/pure.test.ts. */
const pure: PurePort = {
  answer: async ({ source, questions }) => {
    try {
      const { default: f } = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)) as { default: (q: unknown) => unknown };
      return questions.map((q) => ({ said: f(q), ran: [0, source.length] }));
    } catch (e) {
      return questions.map(() => ({ failed: (e as Error).message }));
    }
  },
};

/** `writes`: what the writer answers, one after the other, and the last one from then on. */
async function machine(writes: string | string[], letters: string[], o: { nameless?: true } = {}) {
  const written = [writes].flat();
  const root = mkdtempSync(join(tmpdir(), "smith-"));
  mkdirSync(join(root, "genome", "thinker"), { recursive: true });
  writeFileSync(join(root, "genome", "thinker", "cell.toml"), THINKER);
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "step-smith.json"), JSON.stringify({ enabled: true }));
  const clock = fixedClock();
  const asked: ModelCall[] = [];
  const model: ModelPort = {
    name: "test",
    provider: "maker",
    call: async (c) => {
      asked.push(c);
      const letter = /^Keep or drop\? (.*)/.exec(c.prompt)?.[1];
      return { text: letter === undefined ? (written.length > 1 ? written.shift()! : written[0]!) : JSON.stringify({ fit: letter.includes("yes") ? "keep" : "drop" }), costUsd: 0.01, ...(o.nameless ? {} : { model: "m-1" }) };
    },
  };
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 10, clock }), clock, model, pure };
  const open = (cellRoot: string, o = {}) => Cell.open({ cellRoot, orgRoot: root, instanceRoot: root, medium, grants: GRANTS, ...o });
  const hears = async (cell: Cell, type: string, key: string, payload: Record<string, unknown>) => {
    assert.ok(cell.offer(makeEnvelope({ type, payload, source: "test", idempotencyKey: key, now: () => clock.now() })).accepted);
    const [r] = await cell.pump();
    clock.advance(1000);
    return r!;
  };
  const thinker = await open(join(root, "genome", "thinker"));
  for (const [i, text] of letters.entries()) await hears(thinker, "task.demo.asked", `m${i}`, { text });
  return { root, asked, smith: await open(SMITH), hears, thinker, medium, close: () => (medium.budget.close(), rmSync(root, { recursive: true, force: true })) };
}
const LETTERS = Array.from({ length: 15 }, (_, i) => `letter ${i} ${i % 2 ? "yes" : "no"}`);

test("it reads what the model has answered, writes the code, and the code runs beside the model from then on", async () => {
  const m = await machine(CODE, LETTERS);
  const r = await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  assert.equal(r.status, "ok", r.error);
  const l = learnedOf(m.root, "thinker", "sort")!;
  assert.deepEqual([l.state, l.use, l.versions[0]!.by, l.versions[0]!.exam.differed], ["trying", 1, "m-1", 0]);

  const prompt = m.asked.at(-1)!.prompt;
  const shown = LETTERS.filter((t) => prompt.includes(`"${t}"`));
  assert.ok(shown.length >= 8 && shown.length < LETTERS.length, `${shown.length} of ${LETTERS.length} are shown, and the rest is the exam`);
  assert.match(prompt, /have to be right: fit\./);
  assert.match(prompt, /THE CODE THERE IS NOW\nNone yet\./);
  assert.equal(existsSync(join(m.root, "out", "cells", "step-smith", "cases")), false, "other workers' letters are not kept a second time");

  await m.hears(m.thinker, "task.demo.asked", "next", { text: "yes again" });
  const e = m.medium.journal.read({ cell: "thinker", step: "sort" }).at(-1)!;
  assert.deepEqual([e.executor, e.shadowMatched, e.learned], ["shadow", true, 1]);
  m.close();
});

test("a program that does not say which model wrote for it leaves its maker's name: nobody takes the code for a person's", async () => {
  const m = await machine(CODE, LETTERS, { nameless: true });
  await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  assert.equal(learnedOf(m.root, "thinker", "sort")!.versions[0]!.by, "maker");
  m.close();
});

test("with too few answers no model is asked, and the try is written down", async () => {
  const m = await machine(CODE, LETTERS.slice(0, 2));
  const before = m.asked.length;
  const r = await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  const { said, misses } = learnedOf(m.root, "thinker", "sort")!.tried!;
  assert.deepEqual([r.status, m.asked.length - before, misses], ["ok", 0, undefined]);
  assert.match(said, /has 2 kept answer\(s\), and that is too few/);
  m.close();
});

test("an answer without code is paid for, and changes nothing", async () => {
  const m = await machine("I would rather write a poem.", LETTERS);
  const r = await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  assert.equal(r.status, "ok");
  assert.deepEqual([learnedOf(m.root, "thinker", "sort")!.versions.length, learnedOf(m.root, "thinker", "sort")!.use], [0, 0]);
  m.close();
});

const BREAKS = '=== file: step.mjs ===\nconst yes = new RegExp("(yes");\nexport default ({ input }) => ({ fit: yes.test(input.text) ? "keep" : "drop" });\n=== end ===\n';

test("code that does not run goes back to its writer once, with the reason and without a letter", async () => {
  const m = await machine([BREAKS, CODE], LETTERS);
  const before = m.asked.length;
  const r = await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  assert.equal(r.status, "ok", r.error);
  assert.equal(m.asked.length - before, 2);
  const again = m.asked.at(-1)!.prompt;
  assert.match(again, /Invalid regular expression/);
  assert.ok(again.includes('new RegExp("(yes")'), "it gets its own code back");
  assert.deepEqual(LETTERS.filter((t) => again.includes(t)), []);
  const l = learnedOf(m.root, "thinker", "sort")!;
  assert.deepEqual([l.use, l.versions.length, l.versions[0]!.exam.differed], [1, 1, 0]);
  m.close();
});

test("the second code that does not run is the last one", async () => {
  const m = await machine(BREAKS, LETTERS);
  const before = m.asked.length;
  const r = await m.hears(m.smith, "task.ops.answers_gathered", "due", { cell: "thinker", step: "sort" });
  const l = learnedOf(m.root, "thinker", "sort")!;
  assert.deepEqual([r.status, m.asked.length - before, l.versions.length], ["ok", 2, 0]);
  assert.match(l.tried!.said, /does not run/);
  assert.equal(l.tried!.misses, 1, "one try, and not two");
  m.close();
});
