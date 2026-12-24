// `stem-cell learn` and `learned` in processes of their own (2026-12-23): a model's answers become code, the code is
// examined, the owner lets it answer, and from then on the model is asked about the rest only.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteJournal, collect } from "@stem-cell/medium";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

const SORTER = `name = "sorter"
domain = "demo"
workflow = "sorter"
consumes = ["task.demo.letter"]
produces = ["task.demo.sorted"]
needs = ["delivery", "journal", "clock", "model", "budget"]
queue_limit = 10
max_runs_per_hour = 100

[budget]
max_usd_per_run = 1.0

[[steps]]
name = "sort"
executor = "ai"
prompt = "Is this an order? {{input.text}} Answer {\\"order\\": true} or {\\"order\\": false}."
[steps.compare]
format = "json"
equal = ["order"]

[[steps]]
name = "say"
executor = "code"
module = "steps/say.mjs"
`;

/** The model's tool: it counts what it was asked, sorts letters by a rule of its own, and writes that rule down when asked to. */
const CLAUDE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
appendFileSync(process.env.HOME + "/asked", prompt.startsWith("Is this") ? "letter\\n" : "lesson\\n");
const code = 'export default ({ input }) => input.text.length > 200 ? { askModel: "too long for a rule" } : { order: input.text.includes("buy") };';
const answer = prompt.startsWith("Is this") ? JSON.stringify({ order: prompt.includes("buy") }) : "=== file: step.mjs ===\\n" + code + "\\n=== end ===";
console.log(JSON.stringify({ result: answer, total_cost_usd: 0.01, modelUsage: { "claude-test-1": { costUSD: 0.01 } } }));
`;

/** What one process of the command line said. It is detached, so whoever runs the tests at a keyboard is not asked anything. */
const started = async (env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number | null; out: string }> => {
  const r = await collect(spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env, detached: true }), { timeoutMs: 60_000, label: args.join(" ") });
  return { code: r.code, out: `${r.stdout}${r.stderr}` };
};

test("a model's answers become code, and the owner lets it answer", { skip: !canJail() && "bubblewrap is not usable here" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "learned-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, body: string): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), body);
  };
  put("home/asked", "");
  put("bin/claude", CLAUDE);
  put("bin/package.json", '{"type":"module"}');
  chmodSync(join(dir, "bin", "claude"), 0o755);
  put("state/genome/sorter/cell.toml", SORTER);
  put("state/genome/sorter/steps/say.mjs", "export default async (ctx) => ({ output: JSON.parse(ctx.state.sort.text ?? JSON.stringify(ctx.state.sort)) });\n");
  put("state/out/config/cells/sorter.json", '{"enabled": true}');
  put("state/out/config/organism.json", JSON.stringify({ enabled: false, sandbox: { mode: "bwrap" }, policy: { codability: { check: 0 } } }));
  const now = Date.now();
  for (let i = 0; i < 24; i++) {
    const text = `${i % 2 ? "I would like to buy" : "How are"} ${i} apples`;
    const kept = { at: new Date(now - i * 1000).toISOString(), runId: `r${i}`, type: "task.demo.letter", input: { text }, state: {}, output: { text: JSON.stringify({ order: i % 2 === 1 }) }, model: "claude-test-1", provider: "anthropic", costUsd: 0.01 };
    put(`state/out/cells/sorter/cases/sort/${String(now - i * 1000).padStart(14, "0")}-r${i}.json`, JSON.stringify(kept));
  }
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const env = { ...rest, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, STEM_CELL_INSTANCE: join(dir, "state"), STEM_CELL_MODEL_CMD: "claude" };
  const cli = (...args: string[]) => started(env, args);
  const asked = (): string[] => readFileSync(join(dir, "home", "asked"), "utf8").split("\n").filter(Boolean);
  const sorted = async (text: string) => {
    const r = await cli("run", "sorter", "--json", JSON.stringify({ text }));
    assert.equal(r.code, 0, r.out);
    const journal = new SqliteJournal(join(dir, "state", "out", "events.sqlite"));
    const last = journal.read({ cell: "sorter", step: "sort" }).at(-1)!;
    journal.close();
    return last;
  };

  const denied = await cli("learn", "sorter/sort");
  assert.equal(denied.code, 1);
  assert.match(denied.out, /step-smith stays off.*--allow/s, "it shows letters to a model and keeps code, so the owner allows that first");
  const learnt = await cli("learn", "sorter/sort", "--allow", "territory.write", "--allow", "corpus.egress");
  assert.equal(learnt.code, 0, learnt.out);
  assert.match(learnt.out, /✅ sorter\/sort: version 1 gave (\d+) of \1 answers at its exam, and it runs beside the model · \$0\.01/);
  assert.deepEqual(asked(), ["lesson"]);

  const beside = await sorted("Please let me buy a pear");
  assert.deepEqual([beside.executor, beside.shadowMatched, beside.learned, asked().at(-1)], ["shadow", true, 1, "letter"], "while it is tried, the model's answer counts and the code runs beside it");

  const tried = await cli("rehearse", "sorter/sort");
  assert.equal(tried.code, 0, tried.out);
  assert.match(tried.out, /version 1 is of .* Of the 1 answers since then: 1 agreed, 0 differed, 0 left to the model/, "without a draft of its own the learned code is tried, and what it was not written from is counted apart");

  assert.match((await cli("learned", "sorter/sort", "on")).out, /answers since .*version 1/);
  const many = asked().length;
  const free = await sorted("Can I buy a plum?");
  assert.deepEqual([free.executor, free.costUsd ?? 0, free.learned, asked().length], ["code", 0, 1, many], "the code has answered and nobody was asked");
  const unsure = await sorted(`Buy ${"x".repeat(300)}`);
  assert.deepEqual([unsure.costUsd, asked().length], [0.01, many + 1], "what the code is not sure about goes to the model");

  const shown = await cli("learned", "sorter/sort");
  assert.match(shown.out, /→ version 1 .*claude-test-1.*from 24 answers/);
  assert.match(shown.out, /export default/);
  assert.match((await cli("learned")).out, /sorter\/sort +answers since .*right in (\d+) of \1 \(\d+ of them at its exam\), and the goal is 95% of 50.*; 2 answer\(s\) of the model for \$0\.02 since the last try, and a try is due after every 20/);

  const wrong = await cli("learned", "sorter", "--goal", "0.95");
  assert.deepEqual([wrong.code, /goal is a percentage from 50 to 100, for example 95, and not 0\.95/.test(wrong.out)], [1, true], wrong.out);
  const higher = await cli("learned", "sorter", "--goal", "100", "--sample", "2");
  assert.match(higher.out, /✅ sorter: code answers alone once 100% of its last 2 answers are the model's as well/);
  const rhythm = await cli("learned", "sorter", "--every", "10", "--tries", "3");
  assert.match(rhythm.out, /100% of its last 2 answers.*After every 10 answers of the model it is written anew.*3 tries in a row/s);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "state", "out", "config", "cells", "sorter.json"), "utf8")), { enabled: true, learned: { goal: 100, sample: 2, every: 10, tries: 3 } });
  assert.equal((await sorted("Do let me buy a fig")).executor, "shadow", "more is asked of it now than on the day it was let on");
  assert.match((await cli("learned", "sorter/sort")).out, /beside the model again \(its goal is higher now\), version 1: right in 2 of 2, and the goal is 100% of 2/);
  assert.match((await cli("learned", "sorter/sort", "off")).out, /off: the owner has said no/);
  assert.equal((await sorted("May I buy bread?")).executor, "ai");
  assert.ok(existsSync(join(dir, "state", "out", "learned", "sorter", "sort", "1.mjs")), "a no throws nothing away");
});

test("whoever comes with old answers need not wait for new ones", { skip: !canJail() && "bubblewrap is not usable here" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "brought-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, body: string): void => (mkdirSync(join(dir, file, ".."), { recursive: true }), writeFileSync(join(dir, file), body));
  put("home/asked", "");
  put("bin/claude", CLAUDE);
  put("bin/package.json", '{"type":"module"}');
  chmodSync(join(dir, "bin", "claude"), 0o755);
  put("state/genome/sorter/cell.toml", SORTER);
  put("state/genome/sorter/steps/say.mjs", "export default async (ctx) => ({ output: JSON.parse(ctx.state.sort.text) });\n");
  put("state/out/config/cells/sorter.json", '{"enabled": true}');
  put("state/out/config/organism.json", '{"enabled": false, "sandbox": {"mode": "bwrap"}}');
  const old = Array.from({ length: 24 }, (_, i) => ({ at: `2026-03-${String(i + 1).padStart(2, "0")}T09:00:00Z`, input: { text: `${i % 2 ? "I would like to buy" : "How are"} ${i} apples` }, answer: { order: i % 2 === 1 }, provider: "anthropic" }));
  put("log.jsonl", [...old.map((o) => JSON.stringify(o)), '{"input": {"text": "and?"}}', "{broken"].join("\n"));
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const cli = (...args: string[]) => started({ ...rest, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, STEM_CELL_INSTANCE: join(dir, "state"), STEM_CELL_MODEL_CMD: "claude" }, args);

  assert.match((await cli("learn", "sorter/sort", "--from", join(dir, "none.jsonl"))).out, /✗ there is no file .*none\.jsonl/);
  const learnt = await cli("learn", "sorter/sort", "--from", join(dir, "log.jsonl"), "--allow", "territory.write", "--allow", "corpus.egress");
  assert.equal(learnt.code, 0, learnt.out);
  assert.match(learnt.out, /✅ sorter\/sort: 24 answer\(s\) from .*log\.jsonl are kept now\n {4}line 25 is no use: it has no answer\n {4}line 26 is no use: it is no JSON object\n/);
  assert.match(learnt.out, /✅ sorter\/sort: version 1 gave (\d+) of \1 answers at its exam, and it runs beside the model/);
  assert.match((await cli("learned", "sorter/sort")).out, /→ version 1 .*from 24 answers/);
});

test("one machine gives its code away, and another finds out on its own answers whether it is any good", { skip: !canJail() && "bubblewrap is not usable here" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  /** a machine with the sorter and its kept answers: an order has the word "buy" in it, or whatever `order` says */
  const machine = (name: string, texts: string[], order = (t: string) => t.includes("buy")) => {
    const root = join(dir, name);
    const put = (file: string, body: string): void => (mkdirSync(join(root, file, ".."), { recursive: true }), writeFileSync(join(root, file), body));
    put("genome/sorter/cell.toml", SORTER);
    put("genome/sorter/steps/say.mjs", "export default async (ctx) => ({ output: JSON.parse(ctx.state.sort.text) });\n");
    put("out/config/cells/sorter.json", '{"enabled": true}');
    put("out/config/organism.json", '{"enabled": false}');
    texts.forEach((text, i) => {
      const at = Date.now() - (texts.length - i) * 1000;
      put(`out/cells/sorter/cases/sort/${String(at).padStart(14, "0")}-r${i}.json`, JSON.stringify({ at: new Date(at).toISOString(), runId: `r${i}`, type: "task.demo.letter", input: { text }, state: {}, output: { text: JSON.stringify({ order: order(text) }) } }));
    });
    return { root, put, cli: (...args: string[]) => started({ ...rest, HOME: dir, STEM_CELL_INSTANCE: root }, args) };
  };
  const letters = (n: number, thing: string) => Array.from({ length: n }, (_, i) => `${i % 2 ? "please let me buy" : "how are"} the ${thing} ${i}`);
  const home = machine("home", [...letters(8, "pears"), "Anna wants to buy a boat"]);
  const learned = { state: "on", use: 1, since: "2026-12-23T00:00:00.000Z", question: "q", versions: [{ n: 1, at: "2026-12-23T00:00:00.000Z", from: 9, by: "claude-test-1", exam: { agreed: 3, differed: 0, unsure: 0, failed: 0 } }] };
  home.put("out/learned/sorter/sort/state.json", JSON.stringify(learned));
  home.put("out/learned/sorter/sort/1.mjs", 'export default ({ input }) => {\n  if (/anna|buy/i.test(input.text)) return { order: true };\n  if (input.text.includes("zebra")) return { order: true };\n  return { order: false };\n};\n');

  const file = join(dir, "s.mjs");
  const asked = await home.cli("learned", "give", "sorter/sort", file);
  assert.equal(asked.code, 1);
  assert.match(asked.out, /This one stands in one single letter of yours.*\n {2}anna\n.*--yes/, "nobody is at the keyboard, so nothing goes out");
  const given = await home.cli("learned", "give", "sorter/sort", file, "--yes");
  assert.equal(given.code, 0, given.out);
  const text = readFileSync(file, "utf8");
  assert.ok(text.includes("// worker: sorter\n") && text.includes("zebra") && !text.includes("boat"));
  const [, secret] = /^STEM_CELL_KEY=(.*)$/m.exec(readFileSync(join(home.root, ".env"), "utf8"))!;
  assert.ok(!text.includes(secret!));
  const print = /signed: ([0-9a-f-]{19})/.exec(given.out)![1]!;

  const other = machine("other", letters(10, "plums"));
  const taken = await other.cli("learned", "take", file);
  assert.equal(taken.code, 0, taken.out);
  assert.ok(taken.out.includes(`signed by ${print}`));
  assert.match(taken.out, /its giver says: 3 of 3 answers/);
  assert.match(taken.out, /✅ sorter\/sort: here it gives 10 of 10 answers\. By itself it may give 10 of them today/);
  const shown = await other.cli("learned", "sorter/sort");
  assert.match(shown.out, new RegExp(`→ version 1 .* given by the machine ${print.replaceAll("-", "")}`));

  // where the letters mean something else, no word of its giver helps it
  const third = machine("third", letters(10, "plums"), (text) => !text.includes("buy"));
  const refused = await third.cli("learned", "take", file);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /❌ sorter\/sort: it is no good for this machine: 0 of 10 answers \(wrong in 10\)/);
  // one with no letters yet lets it run beside the model
  assert.match((await machine("fourth", []).cli("learned", "take", file)).out, /✅ sorter\/sort: no answers are kept here yet/);
  writeFileSync(file, text.replace("zebra", "horse"));
  assert.match((await other.cli("learned", "take", file)).out, /has been changed since it was signed/);
});
