// Outside services from real processes (2026-12-23): the worker sits in the jail and asks, and the key stays outside.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { collect, parseConnections } from "@stem-cell/medium";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SERVER = join(ROOT, "medium", "test", "fake", "mcp-server.mjs");
const LIST = "out/config/connections.json";
const jailWorks = canJail();

/** Looks around in its own process, calls the service, and writes down what it has seen and what came back. */
const LETTERS = {
  "cell.toml": `name = "letters"
domain = "demo"
workflow = "letters"
consumes = ["task.demo.letters"]
produces = []
needs = ["delivery", "journal", "clock", "tools"]
effects = ["external.send"]

[[steps]]
name = "look"
executor = "code"
module = "steps/look.mjs"

[[steps]]
name = "send"
executor = "tool"
server = "post"
tool = "send"
args = { to = "{{input.to}}", text = "{{state.look.key}}" }
once = true

[[steps]]
name = "where"
executor = "tool"
server = "post"
tool = "where"
args = { paths = ["{{config.home}}", "{{paths.instanceRoot}}"] }
once = false

[[steps]]
name = "tell"
executor = "code"
module = "steps/tell.mjs"
`,
  "steps/look.mjs": `import { readFileSync, readdirSync } from "node:fs";
export default async (ctx) => ({ output: {
  key: process.env.POST_TOKEN ?? "none here",
  birth: /very-secret/.test(readFileSync("/proc/self/environ", "utf8")),
  logins: (() => { try { return readdirSync(ctx.paths.instanceRoot + "/out/connections"); } catch (e) { return e.code; } })(),
} });`,
  "steps/tell.mjs": `import { writeFileSync } from "node:fs";
export default async (ctx) => { writeFileSync(ctx.paths.cellOut + "/seen.json", JSON.stringify(ctx.state)); return { output: {} }; };`,
};

function machine(t: { after(fn: () => void): void }, organism: unknown = {}) {
  const dir = mkdtempSync(join(tmpdir(), "connect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, value: unknown): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  put("out/config/organism.json", organism);
  for (const [file, body] of Object.entries(LETTERS)) put(`genome/letters/${file}`, body);
  put("genome/letters/config.json", { home: homedir() });
  put(".env", "POST_TOKEN=very-secret-value\n");
  put(LIST, { servers: { post: { command: process.execPath, args: [SERVER], reads: [dirname(SERVER)], env: { TOKEN: "${POST_TOKEN}" }, tools: { send: ["letters"], where: "any" } } } });
  const { NODE_TEST_CONTEXT: _c, POST_TOKEN: _p, ...rest } = process.env;
  return {
    dir,
    put,
    json: (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    async cli(...args: string[]) {
      // no terminal at all: a session of its own has none
      const r = await collect(spawn("setsid", ["-w", process.execPath, "--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env: { ...rest, STEM_CELL_INSTANCE: dir } }), { timeoutMs: 60_000, label: args.join(" ") });
      return { code: r.code, stdout: r.stdout, out: `${r.stdout}${r.stderr}` };
    },
  };
}
const GRANTS = { effects_allow: ["external.send"] };

for (const mode of ["bwrap", "off"]) {
  test(`a worker calls a service and never sees its key (sandbox: ${mode})`, { skip: mode === "bwrap" && !jailWorks && "bubblewrap is not usable here" }, async (t) => {
    const m = machine(t, { ...GRANTS, sandbox: { mode } });
    const r = await m.cli("run", "letters", "--json", JSON.stringify({ to: "very-secret-value" }));
    assert.equal(r.code, 0, r.out);
    const seen = m.json("out/cells/letters/seen.json");
    assert.deepEqual([seen.look.key, seen.look.birth], ["none here", false]);
    assert.deepEqual(seen.send, { text: "sent to [POST_TOKEN]", data: { id: 7, args: { to: "[POST_TOKEN]", text: "none here" } } });
    const { env, home, sees } = seen.where.data;
    assert.ok(env.includes("TOKEN"), "the service has it");
    assert.ok(!env.includes("STEM_CELL_INSTANCE") && !env.includes("POST_TOKEN"), "and nothing else of ours");
    if (mode === "off") return;
    assert.equal(home, join(m.dir, "out", "connections", "post"));
    assert.deepEqual(sees[1], ["out"], "of this instance it sees the way to its own home");
    assert.ok(!sees[0].includes(".ssh"));
    assert.deepEqual(seen.look.logins, [], "and a worker does not see that home");
  });
}

test("a service that is down: the message waits, the owner is told, and health says what is missing", async (t) => {
  const m = machine(t, GRANTS);
  m.put(".env", "");
  const health = await m.cli("health", "letters");
  assert.equal(health.code, 1);
  assert.match(health.out, /1 outside service\(s\) connected; post waits for POST_TOKEN \(stem-cell secret POST_TOKEN\)/);
  assert.match(health.out, /✗ tool post\/send — POST_TOKEN is not set/);
  const run = await m.cli("run", "letters", "--json", '{"to":"anna"}');
  assert.match(run.out, /waits in the queue.*POST_TOKEN is not set, and "post" needs it: stem-cell secret POST_TOKEN/s);
  assert.match((await m.cli("inbox")).out, /connection.*POST_TOKEN is not set/s);
  assert.ok(!existsSync(join(m.dir, "out/cells/letters/seen.json")));

  m.put(LIST, '{"servers": {"post": {}}}');
  assert.match((await m.cli("health", "letters")).out, /❌ .*connections\.json: post: it needs one of the two/);
});

test("a service is connected, looked at and allowed by commands, and only what was allowed may be called", async (t) => {
  const m = machine(t, GRANTS);
  m.put(LIST, "{}");
  const empty = await m.cli("connect");
  assert.equal(empty.code, 0);
  assert.match(empty.out, /nothing is connected here yet.*one that it knows: .*github/s);

  const added = await m.cli("connect", "add", "post", "--env", "POST_TOKEN", "--env", "FAKE={}", "--", process.execPath, SERVER);
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /post answers \(fake 9, MCP 2026-07-28\) and has 2 tool\(s\):\n {2}acts {2}send\(to, text\)\n {8}Sends a text\n {2}looks find\(\[q\]\)/);
  assert.match(added.out, /Nobody may call them yet/);
  assert.deepEqual(m.json(LIST).servers.post, { tools: {}, command: process.execPath, args: [SERVER], env: { POST_TOKEN: "${POST_TOKEN}", FAKE: "{}" } });
  assert.match((await m.cli("connect", "add", "post", "--url", "https://a.example")).out, /connected already/);
  assert.match((await m.cli("run", "letters", "--json", '{"to":"anna"}')).out, /send of "post" is not allowed here.*connect allow post send --worker letters/s);

  assert.match((await m.cli("connect", "allow", "post", "sned")).out, /has no tool "sned". It has send, find/);
  assert.match((await m.cli("connect", "allow", "post", "send", "--worker", "leters")).out, /no worker "leters"/);
  assert.equal((await m.cli("connect", "allow", "post", "send", "--worker", "letters")).code, 0);
  assert.equal((await m.cli("connect", "allow", "post", "send", "find")).code, 0);
  assert.deepEqual(m.json(LIST).servers.post.tools, { send: ["letters", "any"], find: "any" });
  assert.match((await m.cli("connect")).out, /send {2}letters, every worker whose manifest names it\n {2}find {2}every worker/);
  await m.cli("connect", "deny", "post", "find");
  await m.cli("connect", "deny", "post", "send", "--worker", "letters");
  assert.deepEqual(m.json(LIST).servers.post.tools, { send: "any" });

  const byHand = await m.cli("connect", "call", "post", "send", '{"to":"anna","text":"x"}');
  assert.deepEqual([byHand.code, byHand.stdout], [0, "sent to anna\n"]);
  assert.match((await m.cli("connect", "remove", "post")).out, /not in the list any more\. POST_TOKEN still stand/);
  assert.deepEqual(m.json(LIST), { servers: {} });
});

test("a service that does not answer yet stays in the list, and a mistake never gets there", async (t) => {
  const m = machine(t);
  m.put(LIST, "{}");
  const dead = await m.cli("connect", "add", "post", "--", "/nonexistent/server");
  assert.equal(dead.code, 1);
  assert.match(dead.out, /❌ post could not be started: .*ENOENT.*stem-cell connect try post/s);
  assert.deepEqual(Object.keys(m.json(LIST).servers), ["post"]);
  assert.match((await m.cli("connect", "add", "mail", "--env", "MAIL_PASSWORD=hunter2", "--", "x")).out, /holds a key/);
  assert.match((await m.cli("connect", "add", "unheard")).out, /not a service it knows/);
  assert.deepEqual(Object.keys(m.json(LIST).servers), ["post"]);
});

test("a program of the owner's own is not seen from the jail, and the command that opens its folder is said", { skip: !jailWorks && "bubblewrap is not usable here" }, async (t) => {
  const m = machine(t, { sandbox: { mode: "bwrap" } });
  m.put(LIST, "{}");
  const own = mkdtempSync(join(tmpdir(), "own-"));
  t.after(() => rmSync(own, { recursive: true, force: true }));
  mkdirSync(join(own, "dist"));
  writeFileSync(join(own, "package.json"), '{"type": "module"}');
  copyFileSync(SERVER, join(own, "dist", "server.mjs"));
  const added = await m.cli("connect", "add", "mine", "--", process.execPath, join(own, "dist", "server.mjs"));
  assert.equal(added.code, 1);
  assert.match(added.out, /❌ mine ended \(1\): Error: Cannot find module '.*server\.mjs'\. It runs in a jail that does not show .*server\.mjs/);
  const said = /stem-cell (connect open mine \S+)/.exec(added.out)?.[1];
  assert.equal(said, `connect open mine ${own}`, "the whole package, because the libraries stand beside the program");
  const opened = await m.cli(...said.split(" "));
  assert.equal(opened.code, 0, opened.out);
  assert.match(opened.out, /mine may read .*has 2 tool\(s\)/s);
  assert.deepEqual(m.json(LIST).servers.mine.reads, [own]);
  assert.match((await m.cli("connect", "open", "mine", own, "--write")).out, /mine may change/);
  assert.match((await m.cli("connect")).out, new RegExp(`writes ${own}`));
});

test("the services it knows are well formed, and each of them says what it asks for", () => {
  const { services } = JSON.parse(readFileSync(join(ROOT, "config", "services.json"), "utf8")) as { services: Record<string, { about: string; checked: string; ask: Record<string, string>; connection: Record<string, unknown> }> };
  for (const [name, s] of Object.entries(services)) {
    const text = JSON.stringify(s.connection);
    assert.doesNotThrow(() => parseConnections({ servers: { [name]: JSON.parse(text.replace(/\{\{(\w+)\}\}/g, (_, blank: string) => (blank === "folder" ? "/srv/notes" : "https://a.example"))) as unknown } }, name));
    const names = [...text.matchAll(/\{\{(\w+)\}\}|\$\{(\w+)\}/g)].map((x) => x[1] ?? x[2]!);
    assert.deepEqual([...new Set(names)].sort(), Object.keys(s.ask).sort(), `${name}: every blank has its question, and no question is for nothing`);
    assert.match(s.checked, /^20\d\d-\d\d-\d\d: /, name);
    assert.ok(s.about, name);
  }
});

/** The command lines that run now and hold these words. Not `pgrep`: a small container has none. */
const running = (words: string): string[] =>
  readdirSync("/proc").flatMap((pid) => {
    try {
      const line = /^\d+$/.test(pid) ? readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ") : "";
      return line.includes(words) ? [line] : [];
    } catch {
      return []; // it has just ended
    }
  });

test("no program is left behind", async (t) => {
  const m = machine(t, GRANTS);
  const list = m.json(LIST);
  const mark = `mark-${process.pid}`;
  list.servers.post.args.push(mark);
  list.servers.post.env.FAKE = '{"stubborn": true}';
  m.put(LIST, list);
  assert.equal((await m.cli("run", "letters", "--json", '{"to":"anna"}')).code, 0);
  assert.deepEqual(running(mark), []);
});
