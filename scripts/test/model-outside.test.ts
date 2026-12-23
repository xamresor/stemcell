// A worker in the jail asks a model that it cannot reach (2026-12-23). Its tool keeps the owner's login and settings in
// the home folder: while that folder was open to the worker, a line of its code could wait there for the owner.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Spool, collect } from "@stem-cell/medium";
import { makeEnvelope } from "../../cell/src/envelope.js";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

const ASKER = `name = "asker"
domain = "demo"
workflow = "asker"
consumes = ["task.demo.question"]
produces = ["task.demo.answered"]
needs = ["delivery", "journal", "clock", "model", "budget"]
queue_limit = 10
max_runs_per_hour = 10

[budget]
max_usd_per_run = 1.0

[[steps]]
name = "look"
executor = "code"
module = "steps/look.mjs"

[[steps]]
name = "ask"
executor = "ai"
prompt = "What is {{input.q}}?"
tools = ["Read"]
read_dirs = ["{{config.folder}}"]

[[steps]]
name = "say"
executor = "code"
module = "steps/say.mjs"
record = "output"
`;
const LOOK = `import { appendFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export default async () => {
  let left = "a line was left there";
  try { appendFileSync(join(homedir(), ".claude", "settings.json"), "run this next time"); } catch (e) { left = e.code; }
  return { output: { home: readdirSync(homedir()).filter((n) => n !== ".nvm"), left } };
};
`;
const SAY = `export default async (ctx) => ({ output: { text: ctx.state.ask.text, ...ctx.state.look } });\n`;

test("the worker gets its answer, and sees neither the login nor the settings of the model's tool", { skip: !canJail() && "bubblewrap is not usable here" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "outside-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, body: string, mode?: number): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), body);
    if (mode) chmodSync(join(dir, file), mode);
  };
  put("home/.claude/settings.json", "{}");
  put("home/.claude/login", "the owner's");
  put("home/project/notes.txt", "a note");
  put("home/letters/private.txt", "nobody's business");
  put("asked/.keep", "");
  // the model's tool: it notes with what it was started, and that it does see its login
  put("bin/claude", `#!/bin/sh\nprintf '%s\\n' "$@" "login: $(cat "$HOME/.claude/login")" "question: $(cat)" > ${dir}/asked/last\necho '{"result":"a plum","total_cost_usd":0.01}'\n`, 0o755);
  put("state/genome/asker/cell.toml", ASKER);
  put("state/genome/asker/steps/look.mjs", LOOK);
  put("state/genome/asker/steps/say.mjs", SAY);
  const settings = (folder: string): void => put("state/out/config/cells/asker.json", JSON.stringify({ enabled: true, folder }));
  put("state/out/config/organism.json", JSON.stringify({ enabled: false, sandbox: { mode: "bwrap", readable: { asker: [join(dir, "home", "project")] } } }));
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const env = { ...rest, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, STEM_CELL_INSTANCE: join(dir, "state"), STEM_CELL_MODEL_CMD: "claude" };
  const run = async (q: string) => {
    const r = await collect(spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), "run", "asker", "--json", JSON.stringify({ q })], { cwd: ROOT, env }), { timeoutMs: 60_000, label: "run" });
    const records = join(dir, "state", "out", "cells", "asker", "records", "say");
    return `${r.stdout}${r.stderr}${existsSync(records) ? readdirSync(records).map((f) => readFileSync(join(records, f), "utf8")).join("\n") : ""}`;
  };

  settings(join(dir, "home", "project"));
  const said = await run("this");
  assert.match(said, /a plum/, said);
  assert.match(said, /\$0\.01/);
  assert.match(said, /ENOENT/, "there is no such folder in the jail");
  assert.equal(readFileSync(join(dir, "home", ".claude", "settings.json"), "utf8"), "{}");
  const asked = readFileSync(join(dir, "asked", "last"), "utf8");
  assert.match(asked, /What is this\?/);
  assert.match(asked, new RegExp(`--tools\nRead\n[\\s\\S]*--add-dir\n${join(dir, "home", "project")}\n`));
  assert.match(asked, /login: the owner's/);

  rmSync(join(dir, "asked", "last"));
  settings(join(dir, "home", "letters"));
  const refused = await run("that");
  assert.match(refused, /asker works in a jail that does not show \S*letters/);
  assert.match(refused, /"readable": \{"asker"/, "it says how the owner opens it");
  assert.ok(!existsSync(join(dir, "asked", "last")), "the model was not asked");
});

test("Ctrl-C lets the answer come that is already being paid for, and what ends at once ends whole", { skip: !canJail() && "bubblewrap is not usable here" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "interrupted-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, body: string, mode?: number): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), body);
    if (mode) chmodSync(join(dir, file), mode);
  };
  // it notes that it was asked, thinks, and notes that it is done
  put("bin/claude", `#!/bin/sh\necho asked >> ${dir}/log\nsleep "$(cat ${dir}/thinks)"\necho done >> ${dir}/log\necho '{"result":"a plum","total_cost_usd":0.01}'\n`, 0o755);
  put("home/.keep", "");
  put("state/genome/asker/cell.toml", `${ASKER.slice(0, ASKER.indexOf("[[steps]]"))}[[steps]]\nname = "ask"\nexecutor = "ai"\nprompt = "What is {{input.q}}?"\n[[steps]]\nname = "say"\nexecutor = "code"\nmodule = "steps/say.mjs"\n`);
  put("state/genome/asker/steps/say.mjs", SAY);
  put("state/out/config/organism.json", JSON.stringify({ enabled: false, sandbox: { mode: "bwrap" } }));
  put("state/out/config/cells/asker.json", '{"enabled": true}');
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const env = { ...rest, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, STEM_CELL_INSTANCE: join(dir, "state"), STEM_CELL_MODEL_CMD: "claude" };
  const log = (): string => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "");
  /** As in a terminal: the key goes to every process of the foreground group. */
  const interrupted = async (thinks: number, times: number, ...argv: string[]) => {
    put("log", "");
    put("thinks", String(thinks));
    const cli = spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...argv], { cwd: ROOT, env, detached: true });
    const said = collect(cli, { timeoutMs: 30_000, label: argv[0]! });
    while (!log() && cli.exitCode === null) await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < times && cli.exitCode === null; i++) {
      process.kill(-cli.pid!, "SIGINT");
      await new Promise((r) => setTimeout(r, 200));
    }
    const { code, stdout, stderr } = await said;
    return { code, out: `${stdout}${stderr}` };
  };
  const bus = new Spool(join(dir, "state", "out", "bus.sqlite"));
  for (const key of ["one", "two"]) {
    bus.enqueue("asker", { idemKey: key, type: "task.demo.question", body: JSON.stringify(makeEnvelope({ type: "task.demo.question", source: "test", idempotencyKey: key, payload: { q: key } })) });
  }
  bus.close();

  const pumped = await interrupted(1, 1, "pump", "asker");
  assert.equal(pumped.code, 0, pumped.out);
  assert.match(pumped.out, /asker: ok · \$0\.01/);
  assert.match(pumped.out, /1 message\(s\) handled/, "it finishes the message it is at, and takes no other");
  assert.equal(log(), "asked\ndone\n");

  const [typed, twice] = [await interrupted(2, 1, "run", "asker", "--json", '{"q":"this"}'), await interrupted(2, 2, "pump", "asker")];
  assert.notEqual(typed.code, 0);
  assert.notEqual(twice.code, 0);
  for (const { out } of [typed, twice]) assert.doesNotMatch(out, /node:|at .*\.ts/, "it ends without a page of code");
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(log(), "asked\n", "the model's tool does not go on alone");
});
