// `models`: which models this machine may ask, which one answers for everybody, and which one a worker was given.
//
// The list is a file of the machine's owner, out/config/models.json (medium/src/model-list.ts). To find models and to
// choose one are two commands on purpose: the first sends nothing, the second lets money be spent.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { getJson, isNear, loadJson, ollamaUrl, parseModels, readModels, saveJson, type Medium, type ModelEntry, type ModelListFile } from "@stem-cell/medium";
import { LOCAL_CELL_CONFIG, LOCAL_ORGANISM_CONFIG } from "../../cell/src/config.js";
import { copiesOf } from "../../cell/src/liveness.js";
import { MODEL_SOURCE } from "../../cell/src/projections.js";
import { Wait } from "../../cell/src/wait.js";
import type { Args } from "./args.js";
import { ENV_FILE, INSTANCE, MODELS_FILE, cellNames, modelList, stepsThatAsk } from "./context.js";
import { addToPath } from "./env-file.js";
import { RELOAD_HOOK, tellTheRunning } from "./switch.js";

const USAGE = `stem-cell models                                  the list, and who asks which
  stem-cell models find                             look for models on this machine and add them (asks nothing)
  stem-cell models use <name|none> [--for <cell>]   let this one answer for everybody, or for one worker
  stem-cell models add <name> --via claude|codex|ollama|openai [--url … --model … --key-env … --price "input=… output=…"|free]
  stem-cell models remove <name>`;

/** Services of the common shape, by the variable their own documents name for the key. */
const SERVICES: Record<string, { url: string; tellsPrice?: boolean }> = {
  OPENROUTER_API_KEY: { url: "https://openrouter.ai/api/v1", tellsPrice: true },
  OPENAI_API_KEY: { url: "https://api.openai.com/v1" },
  MISTRAL_API_KEY: { url: "https://api.mistral.ai/v1" },
  DEEPSEEK_API_KEY: { url: "https://api.deepseek.com" },
  GROQ_API_KEY: { url: "https://api.groq.com/openai/v1" },
  GEMINI_API_KEY: { url: "https://generativelanguage.googleapis.com/v1beta/openai" },
  XAI_API_KEY: { url: "https://api.grok.com/v1", tellsPrice: true },
};

export async function models(m: Medium, args: Args): Promise<number> {
  const [what = "list", name] = args.names;
  switch (what) {
    case "list":
      return list(m);
    case "find":
      return find();
    case "use":
      return use(name, args.text("for"));
    case "add":
      return add(name, args);
    case "remove":
      return remove(name);
    default:
      throw new Error(`no such thing: models ${what}\n  ${USAGE}`);
  }
}

/** Checked before it is written, so a mistake never replaces a list that works. */
const save = (file: ModelListFile): void => saveJson(MODELS_FILE, parseModels(file, MODELS_FILE));

const cellFile = (cell: string): string => join(INSTANCE, LOCAL_CELL_CONFIG(cell));
const givenTo = (cell: string): unknown => loadJson<{ model?: unknown }>(cellFile(cell), {}).model;

/** Who was given this model by name. The rest ask the machine's own choice. */
const usersOf = (name: string): string[] => [
  ...cellNames.filter((c) => givenTo(c) === name),
  ...(loadJson<{ model?: unknown }>(join(INSTANCE, LOCAL_ORGANISM_CONFIG), {}).model === name ? ["every worker without its own (organism.json)"] : []),
];

const known = (file: ModelListFile): string => Object.keys(file.models).join(", ") || "nothing yet: stem-cell models find";

const installed = (command: string): boolean => spawnSync("which", [command]).status === 0;

/** The names a server gives its models, or undefined when nobody answers there. */
async function namesAt(url: string, pick: (answer: Record<string, unknown>) => unknown): Promise<Record<string, unknown>[] | undefined> {
  const r = await getJson(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  const rows = r?.status === 200 && r.json && typeof r.json === "object" ? pick(r.json as Record<string, unknown>) : undefined;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : undefined;
}
const inOllama = (base: string): ReturnType<typeof namesAt> => namesAt(`${base}/api/tags`, (a) => a.models);
const inServer = (base: string): ReturnType<typeof namesAt> => namesAt(`${base}/models`, (a) => a.data);

/** Some only turn a text into numbers for a search. The server says so itself, an older one only by the name. */
const chats = (row: Record<string, unknown>): boolean => {
  const can = row.capabilities;
  if (Array.isArray(can) && can.length) return !can.every((c) => /embed/i.test(String(c)));
  const { family } = (row.details ?? {}) as { family?: string };
  return !/embed|bert|bge-|minilm/i.test(`${String(row.name ?? row.id)} ${family ?? ""}`);
};

/** Could it be asked now? Looked up without asking it anything. */
async function stateOf(e: ModelEntry): Promise<string> {
  switch (e.via) {
    case "claude":
    case "codex":
      return installed(e.command ?? e.via) ? "installed" : `${e.command ?? e.via} is not installed here`;
    case "ollama": {
      const base = ollamaUrl(e.url);
      const rows = await inOllama(base);
      if (!rows) return `nobody answers at ${base}`;
      return rows.some((r) => r.name === e.model || r.name === `${e.model}:latest`) ? "ready" : `not there yet: ollama pull ${e.model}`;
    }
    case "openai":
      if (e.key_env) return process.env[e.key_env] ? "key is set" : `${e.key_env} is not set`;
      return !isNear(new URL(e.url!).hostname) || (await inServer(e.url!)) ? "ready" : `nobody answers at ${e.url}`;
  }
}

async function list(m: Medium): Promise<number> {
  const { list: ports, problem } = modelList();
  if (problem) {
    console.log(`❌ ${problem}`);
    return 1;
  }
  const file = readModels(MODELS_FILE);
  const names = Object.keys(file.models);
  if (!names.length) {
    console.log("this machine has no list of models yet: stem-cell models find");
    return 0;
  }
  const rows = await Promise.all(
    names.map(async (n) => {
      const e = file.models[n]!;
      const closed = new Wait(m.journal, m.clock, MODEL_SOURCE, ports!.port(n)!.name).closed();
      const users = [...(file.default === n ? ["the machine's own choice"] : []), ...usersOf(n)];
      return [`${file.default === n ? "*" : " "} ${n}`, e.model && e.model !== n ? `${e.via} · ${e.model}` : e.via, closed ? `not answering: ${closed.message}` : await stateOf(e), users.join(", ")];
    }),
  );
  const width = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
  console.log(MODELS_FILE);
  for (const r of rows) console.log(r.map((v, i) => v.padEnd(width[i] ?? 0)).join("  ").trimEnd());
  if (process.env.STEM_CELL_MODEL_CMD) console.log(`\nSTEM_CELL_MODEL_CMD=${process.env.STEM_CELL_MODEL_CMD} is set, and it wins over the machine's own choice wherever it is set`);
  else if (file.default === undefined) console.log("\nno choice is made, so only the workers named above ask anybody: stem-cell models use <name>");
  return 0;
}

/** Looks for models on this machine and adds the new ones to the list. Asks none of them anything. */
export async function lookAround(): Promise<{ file: ModelListFile; fresh: string[] }> {
  const file = readModels(MODELS_FILE);
  const here: Record<string, ModelEntry> = {};
  for (const tool of ["claude", "codex"]) {
    const at = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
    if (at) addToPath(ENV_FILE, dirname(at));
  }
  if (installed("claude")) for (const model of ["opus", "sonnet", "haiku"]) here[model] = { via: "claude", model };
  if (installed("codex")) here.gpt = { via: "codex" };
  const base = ollamaUrl(process.env.OLLAMA_HOST);
  for (const r of (await inOllama(base)) ?? []) if (chats(r)) here[String(r.name)] = { via: "ollama", model: String(r.name), ...(process.env.OLLAMA_HOST ? { url: base } : {}) };
  // LM Studio has no variable of its own for this
  const studio = `http://${process.env.STEM_CELL_LM_STUDIO ?? "127.0.0.1:1234"}/v1`;
  for (const r of (await inServer(studio)) ?? []) if (chats(r)) here[String(r.id)] = { via: "openai", url: studio, model: String(r.id), price: "free" };

  const fresh = Object.keys(here).filter((n) => !Object.hasOwn(file.models, n));
  if (fresh.length) save({ ...file, models: { ...file.models, ...Object.fromEntries(fresh.map((n) => [n, here[n]!])) } });
  return { file: readModels(MODELS_FILE), fresh };
}

async function find(): Promise<number> {
  const { file, fresh } = await lookAround();
  const names = Object.keys(file.models);
  for (const n of fresh) console.log(`+ ${n} (${file.models[n]!.via})`);
  if (!fresh.length && names.length) console.log(`nothing new. The list has ${names.join(", ")}`);
  for (const [key, s] of Object.entries(SERVICES)) {
    if (!process.env[key]) continue;
    console.log(`· ${key} is set. A model of that service is added by its name there:\n  stem-cell models add <name> --url ${s.url} --model <model> --key-env ${key}${s.tellsPrice ? "" : ' --price "input=<$ per million tokens> output=<…>"'}`);
  }
  if (!names.length) {
    console.log("no model was found here. Any one of these is enough:\n  the Claude Code or the Codex program, logged in\n  Ollama (ollama.com) with a model of your own: free, and nothing leaves the machine\n  a key for a service: stem-cell models add");
    return 1;
  }
  if (file.default === undefined) console.log(`nothing is asked until one is chosen: stem-cell models use ${names[0]}`);
  return 0;
}

/** What runs already has read its settings. Said by name, because "restart it" without a name helps nobody. */
function sayWhoRuns(cell: string | undefined): void {
  if (existsSync(RELOAD_HOOK)) return tellTheRunning();
  const units = copiesOf(INSTANCE).filter((c) => c.state === "alive" && c.unit && c.role !== "door" && (c.role === "console" || !cell || c.id.split(":")[0] === cell)).map((c) => c.unit!);
  if (units.length) console.log(`running now, and will read this when started again: systemctl --user restart ${units.join(" ")}`);
}

/** Who gets to read what the workers read, when this one answers. Undefined: it stays on a machine of the owner's own. */
export function readerOf(e: ModelEntry): string | undefined {
  if (e.via === "claude") return "Anthropic";
  if (e.via === "codex") return "OpenAI";
  const host = new URL(e.via === "ollama" ? ollamaUrl(e.url) : e.url!).hostname;
  return isNear(host) ? undefined : host;
}

export function use(name: string | undefined, cell: string | undefined): number {
  const file = readModels(MODELS_FILE);
  if (!name) throw new Error(`which one? The list has ${known(file)}`);
  const off = name === "none";
  if (!off && !Object.hasOwn(file.models, name)) throw new Error(`no model "${name}" in the list. It has ${known(file)}`);
  if (cell === undefined) {
    const { default: _was, ...rest } = file;
    save(off ? rest : { ...rest, default: name });
    console.log(off ? "nobody is asked any more, except by the workers that were given a model of their own" : `${name} answers for every worker that was not given a model of its own`);
  } else {
    stepsThatAsk(cell, `stem-cell models use ${name} --for <cell>`);
    const { model: _was, ...rest } = loadJson<Record<string, unknown>>(cellFile(cell), {});
    saveJson(cellFile(cell), off ? rest : { ...rest, model: name });
    console.log(off ? `${cell} asks the machine's own choice again` : `${name} answers for ${cell}`);
  }
  const reader = off ? undefined : readerOf(file.models[name]!);
  if (reader) console.log(`what they read goes to ${reader}`);
  sayWhoRuns(cell);
  return 0;
}

async function add(name: string | undefined, args: Args): Promise<number> {
  if (!name) throw new Error(USAGE);
  const file = readModels(MODELS_FILE);
  const given = { url: args.text("url"), model: args.text("model"), key_env: args.text("key-env"), price: args.text("price") };
  const entry = { via: args.text("via") ?? (given.url ? "openai" : undefined), ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) } as ModelEntry;
  const replaced = Object.hasOwn(file.models, name);
  save({ ...file, models: { ...file.models, [name]: entry } });
  console.log(`${replaced ? "changed" : "added"} ${name}: ${await stateOf(entry)}`);
  if (file.default !== name && !usersOf(name).length) console.log(`nobody asks it yet: stem-cell models use ${name} [--for <cell>]`);
  return 0;
}

function remove(name: string | undefined): number {
  const file = readModels(MODELS_FILE);
  if (!name || !Object.hasOwn(file.models, name)) throw new Error(`no model "${name ?? ""}" in the list. It has ${known(file)}`);
  const users = [...(file.default === name ? ["the machine's own choice"] : []), ...usersOf(name)];
  if (users.length) throw new Error(`${users.join(", ")} uses it. Give them another one first: stem-cell models use <name|none> [--for <cell>]`);
  const { [name]: _gone, ...rest } = file.models;
  save({ ...file, models: rest });
  console.log(`removed ${name}`);
  return 0;
}
