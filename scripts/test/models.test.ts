// `stem-cell models` and `stem-cell measure` (2026-12-23): one list for the machine, and a count instead of a guess.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteJournal, collect } from "@stem-cell/medium";

const ROOT = resolve(import.meta.dirname, "..", "..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

interface Machine {
  dir: string;
  /** what the command printed, and its exit code */
  cli(args: string[], env?: Record<string, string>): Promise<{ code: number | null; stdout: string; out: string }>;
  put(file: string, value: unknown): void;
  read<T>(file: string): T;
  /** a program on this machine's PATH */
  program(name: string, script: string): void;
}

/** A machine with nothing on it but node: no Claude, no Codex, no Ollama and no keys, whatever the real one has. */
function machine(t: { after(fn: () => void): void }): Machine {
  const dir = mkdtempSync(join(tmpdir(), "models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, STEM_CELL_INSTANCE: dir, OLLAMA_HOST: "127.0.0.1:1", STEM_CELL_LM_STUDIO: "127.0.0.1:1" };
  return {
    dir,
    async cli(args, more = {}) {
      const r = await collect(spawn(TSX, [join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env: { ...env, ...more } }), { timeoutMs: 60_000, label: args.join(" ") });
      return { code: r.code, stdout: r.stdout, out: `${r.stdout}${r.stderr}` };
    },
    put(file, value) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
    },
    read: <T>(file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as T,
    program(name, script) {
      writeFileSync(join(bin, name), script);
      chmodSync(join(bin, name), 0o755);
    },
  };
}

const LIST = "out/config/models.json";
type List = { default?: string; models: Record<string, Record<string, unknown>> };

/** Answers like the services do: a list of what it has, and an answer to every question. */
async function service(t: { after(fn: () => void): void }, routes: Record<string, (body: Record<string, unknown>) => unknown>): Promise<string> {
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      const route = routes[req.url ?? ""];
      res.statusCode = route ? 200 : 404;
      res.end(JSON.stringify(route ? route((text ? JSON.parse(text) : {}) as Record<string, unknown>) : { error: "no such page" }));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => server.close());
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("find lists what the machine has, and lets nothing be spent until the owner chooses", async (t) => {
  const m = machine(t);
  m.program("claude", "#!/bin/sh\nexit 1\n");
  m.program("codex", "#!/bin/sh\nexit 1\n");
  const ollama = await service(t, { "/api/tags": () => ({ models: [{ name: "qwen3:4b" }, { name: "nomic-embed-text:latest", details: { family: "nomic-bert" } }] }) });
  const studio = await service(t, { "/v1/models": () => ({ data: [{ id: "maker/local-7b" }, { id: "text-embedding-small" }] }) });
  const r = await m.cli(["models", "find"], { OLLAMA_HOST: ollama, STEM_CELL_LM_STUDIO: studio, MISTRAL_API_KEY: "sk-very-secret-value" });
  assert.equal(r.code, 0, r.out);
  const list = m.read<List>(LIST);
  assert.deepEqual(Object.keys(list.models), ["opus", "sonnet", "haiku", "gpt", "qwen3:4b", "maker/local-7b"]);
  assert.equal(list.default, undefined);
  assert.deepEqual(list.models["maker/local-7b"], { via: "openai", url: `http://${studio}/v1`, model: "maker/local-7b", price: "free" });
  assert.match(r.out, /MISTRAL_API_KEY is set.*\n?.*models add/);
  assert.match(r.out, /nothing is asked until one is chosen: stem-cell models use/);
  assert.doesNotMatch(r.out, /very-secret/);

  m.put(LIST, { ...list, default: "haiku", models: { ...list.models, opus: { via: "claude", model: "opus", timeout_ms: 5000 } } });
  await m.cli(["models", "find"]);
  assert.deepEqual([m.read<List>(LIST).default, m.read<List>(LIST).models.opus!.timeout_ms], ["haiku", 5000], "what the owner wrote stays");
});

test("what Ollama says about a model today does not hide it", async (t) => {
  // the rows of Ollama 0.30.11: every model has an embedding_length, and what it can do stands beside it
  const details = { format: "gguf", family: "qwen35", families: ["qwen35"], parameter_size: "4.2B", context_length: 262144, embedding_length: 2560 };
  const models = [
    { name: "qwen3.5:4b", details, capabilities: ["completion", "tools", "thinking", "vision"] },
    { name: "house-search:latest", details: { ...details, family: "gemma3" }, capabilities: ["embedding"] },
    { name: "older:7b", details },
  ];
  const m = machine(t);
  const r = await m.cli(["models", "find"], { OLLAMA_HOST: await service(t, { "/api/tags": () => ({ models }) }) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(Object.keys(m.read<List>(LIST).models), ["qwen3.5:4b", "older:7b"]);
});

test("a bare machine is told where a model can come from", async (t) => {
  const r = await machine(t).cli(["models", "find"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /no model was found here/);
  assert.match(r.out, /ollama/);
});

test("use: the machine's choice, one worker's own, and back again", async (t) => {
  const m = machine(t);
  m.put(LIST, { models: { sonnet: { via: "claude", model: "sonnet" }, haiku: { via: "claude", model: "haiku" } } });
  m.put("out/config/cells/lead-triage.json", { enabled: true });
  assert.equal((await m.cli(["models", "use", "sonnet"])).code, 0);
  assert.equal(m.read<List>(LIST).default, "sonnet");
  const own = await m.cli(["models", "use", "haiku", "--for", "lead-triage"]);
  assert.equal(own.code, 0, own.out);
  assert.deepEqual(m.read("out/config/cells/lead-triage.json"), { enabled: true, model: "haiku" });
  const shown = await m.cli(["models"]);
  assert.match(shown.out, /\* sonnet .*the machine's own choice/);
  assert.match(shown.out, /haiku .*lead-triage/);
  assert.match((await m.cli(["models", "remove", "haiku"])).out, /lead-triage uses it/);

  await m.cli(["models", "use", "none", "--for", "lead-triage"]);
  assert.deepEqual(m.read("out/config/cells/lead-triage.json"), { enabled: true });
  assert.equal((await m.cli(["models", "remove", "haiku"])).code, 0);
  await m.cli(["models", "use", "none"]);
  assert.equal(m.read<List>(LIST).default, undefined);

  assert.match((await m.cli(["models", "use", "opus"])).out, /no model "opus".*sonnet/);
  assert.match((await m.cli(["models", "use", "sonnet", "--for", "crm-view"])).out, /asks no model/);
  assert.match((await m.cli(["models", "use", "sonnet", "--for", "nobody"])).out, /no worker "nobody"/);
});

test("add takes any service of the common shape; a key on the command line is refused", async (t) => {
  const m = machine(t);
  const r = await m.cli(["models", "add", "small", "--url", "https://api.mistral.ai/v1", "--model", "mistral-small", "--key-env", "MISTRAL_API_KEY", "--price", "input=0.1 output=0.3"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(m.read<List>(LIST).models.small, { via: "openai", url: "https://api.mistral.ai/v1", model: "mistral-small", key_env: "MISTRAL_API_KEY", price: "input=0.1 output=0.3" });
  assert.match(r.out, /MISTRAL_API_KEY is not set/);
  assert.match((await m.cli(["models", "add", "x", "--url", "https://a.example/v1", "--model", "y", "--key-env", "sk-1234567890abcdef"])).out, /name of the variable/);
  assert.deepEqual(Object.keys(m.read<List>(LIST).models), ["small"], "a refused entry is not written");
});

test("a broken list stops the asking and nothing else, and says where the mistake is", async (t) => {
  const m = machine(t);
  m.put(LIST, { default: "sonnet", models: { sonnet: { via: "cloude" } } });
  assert.equal((await m.cli(["inbox"])).code, 0);
  assert.match((await m.cli(["models"])).out, /models\.json: sonnet: via must be one of/);
  assert.match((await m.cli(["health", "crm-view"])).out, /❌ .*models\.json: sonnet/);
  m.put(LIST, "{ not json");
  assert.equal((await m.cli(["inbox"])).code, 0);
  assert.match((await m.cli(["models", "use", "sonnet"])).out, /models\.json/);
  assert.equal(readFileSync(join(m.dir, LIST), "utf8"), "{ not json", "a file that cannot be read is not written over");
});

/** Two model services on one machine, and a worker that sorts letters. */
async function sorter(t: { after(fn: () => void): void }): Promise<Machine> {
  const m = machine(t);
  const asked = (body: Record<string, unknown>): string => (body.messages as { content: string }[])[0]!.content;
  const say = (model: string, kind: string, tokens: number): unknown => ({ model, choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ kind }) } }], usage: { prompt_tokens: 100, completion_tokens: tokens } });
  const right = (body: Record<string, unknown>): string => (asked(body).includes("invoice") ? "money" : "people");
  const at = await service(t, { "/good/chat/completions": (b) => say("good-1", right(b), 1000), "/cheap/chat/completions": (b) => say("cheap-1", right(b), 100), "/weak/chat/completions": () => say("weak-1", "money", 10) });
  const entry = (path: string): unknown => ({ via: "openai", url: `http://${at}/${path}`, model: path, price: "input=1 output=10" });
  m.put(LIST, { default: "good", models: { good: entry("good"), cheap: entry("cheap"), weak: entry("weak") } });
  m.put("out/config/organism.json", { effects_allow: ["corpus.egress"] });
  m.put("genome/sorter/config.json", {});
  m.put("genome/sorter/cell.toml", `
name = "sorter"
domain = "demo"
workflow = "sort"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 50
max_runs_per_hour = 50
needs = ["delivery", "journal", "budget", "clock", "model"]
effects = ["corpus.egress"]

[budget]
max_usd_per_run = 0.5

[[steps]]
name = "sort"
executor = "ai"
prompt = "Sort this letter: {{input.text}}"
[steps.compare]
format = "json"
equal = ["kind"]
`);
  return m;
}

test("measure puts the kept questions to every model, and names the cheapest that is good enough", async (t) => {
  const m = await sorter(t);
  assert.match((await m.cli(["measure", "sorter/sort"])).out, /no questions of sorter\/sort yet/);
  for (const text of ["an invoice", "a letter", "another invoice", "a card"]) {
    const r = await m.cli(["run", "sorter", "--json", JSON.stringify({ text })]);
    assert.equal(r.code, 0, r.out);
  }
  const r = await m.cli(["measure", "sorter/sort", "--answers"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /4 question\(s\)/);
  assert.match(r.out, /good +4 of 4 +\$0\.01 /);
  assert.match(r.out, /cheap +4 of 4 .*\$0\.0011/);
  assert.match(r.out, /weak +2 of 4/);
  assert.match(r.out, /weak: .*kind "money" \(then "people"\)/, "where it differed, and in what");
  assert.match(r.out, /good .*compared with its own answers/);
  assert.match(r.out, /stem-cell models use cheap --for sorter/);
  assert.match(r.out, /4 question\(s\) are few/);

  const two = JSON.parse((await m.cli(["measure", "sorter/sort", "--models", "good,weak", "--cases", "2", "--reference", "good", "--json"])).stdout) as { reference: string; models: { name: string; agreed: number }[]; cases: unknown[] };
  assert.deepEqual([two.reference, two.models.map((x) => x.name), two.cases.length], ["good", ["good", "weak"], 2]);
  assert.match((await m.cli(["measure", "sorter/sort", "--models", "good,best"])).out, /no model "best"/);
  assert.match((await m.cli(["measure", "sorter/sort", "--max-usd", "0"])).out, /--max-usd/);

  const journal = new SqliteJournal(join(m.dir, "out", "events.sqlite"));
  assert.equal(journal.read({ cell: "sorter", step: "measure" }).length, 2);
  assert.equal(journal.read({ cell: "sorter", step: "sort" }).at(-1)!.provider?.startsWith("127.0.0.1"), true);
  journal.close();
});
