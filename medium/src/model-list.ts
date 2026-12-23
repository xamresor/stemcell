// The models this machine is connected to: one list, one way to connect any of them.
//
// WHY (2026-12-23, asked for by the owner). A process knew one model, from its own environment. So nothing could be
// tried on two of them, a timer without the variable had none, and every new service was a new adapter. Now the machine
// has a file, `out/config/models.json`, and an entry says through which connector a model is reached:
//
//   claude   the Claude Code program, with the login it already has
//   codex    the Codex program, likewise
//   ollama   a model on a machine of the owner's own
//   openai   any service that speaks the OpenAI-shaped API: OpenRouter, Mistral, DeepSeek, Groq, LM Studio, …
//
// The file is the owner's word, so it is also the switch: without a `default` nothing is asked and nothing is spent. A
// key never stands in it, only the name of its variable.
import { CliModel } from "./model-cli.js";
import { CodexCliModel } from "./model-codex.js";
import { OllamaModel, ollamaUrl } from "./model-ollama.js";
import { OpenAiModel } from "./model-openai.js";
import { parsePrice } from "./model-price.js";
import type { ModelPort, ModelsPort } from "./ports.js";
import { loadJson } from "./store.js";

/** What each connector takes besides `via`; the ones it cannot do without are marked. */
const TAKES = {
  claude: { model: "", command: "", timeout_ms: "" },
  codex: { model: "", command: "", timeout_ms: "", price: "" },
  ollama: { model: "needed", url: "", room: "", timeout_ms: "" },
  openai: { url: "needed", model: "needed", key_env: "", price: "", timeout_ms: "", extra: "" },
} as const;

export type ModelConnector = keyof typeof TAKES;
export const MODEL_CONNECTORS = Object.keys(TAKES) as ModelConnector[];

export interface ModelEntry {
  via: ModelConnector;
  /** as the connector calls it: "sonnet", "qwen3:4b", "mistralai/mistral-small" */
  model?: string;
  /** claude, codex: the program, when it is not the one on the PATH */
  command?: string;
  /** openai: where the API lives. ollama: the machine it runs on, when it is not this one */
  url?: string;
  /** openai: the name of the variable with the key */
  key_env?: string;
  /** dollars per million tokens, "input=1.25 cached=0.125 output=10", or "free" */
  price?: string;
  /** ollama: the least room for a prompt and its answer, in tokens */
  room?: number;
  timeout_ms?: number;
  /** openai: more fields for every request */
  extra?: Record<string, unknown>;
}

export interface ModelListFile {
  default?: string;
  models: Record<string, ModelEntry>;
}

const NAME = /^[\w.:/-]{1,80}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A value is hidden from logs and pages by the name of its variable, so the name has to say what is in it. */
const SAYS_SECRET = /(?:^|_)(?:API_?KEY|ACCESS_KEY|SECRET_KEY|SECRET|TOKEN)(?:_|$)/i;

function parseEntry(raw: unknown, at: string): ModelEntry {
  const no = (why: string): Error => new Error(`${at}: ${why}`);
  if (!isRecord(raw)) throw no("this is not an entry, like {\"via\": \"claude\", \"model\": \"sonnet\"}");
  const via = raw.via as ModelConnector;
  if (!MODEL_CONNECTORS.includes(via)) throw no(`via must be one of ${MODEL_CONNECTORS.join(", ")}`);
  const takes: Record<string, string> = TAKES[via];
  for (const k of Object.keys(raw)) {
    if (k === "via" || k in takes) continue;
    if (/key|token|secret/i.test(k)) throw no(`"${k}" is not taken: write key_env with the name of the variable, and the key itself into .env`);
    throw no(`"${k}" is not known here: ${via} takes ${Object.keys(takes).join(", ")}`);
  }
  for (const [k, needed] of Object.entries(takes)) {
    const v = raw[k];
    if (v === undefined) {
      if (needed) throw no(`${k} is missing`);
    } else if (k === "room" || k === "timeout_ms") {
      if (!(typeof v === "number" && v > 0)) throw no(`${k} must be a number above zero`);
    } else if (k === "extra") {
      if (!isRecord(v)) throw no("extra must be the fields to add, like {\"reasoning_effort\": \"low\"}");
    } else if (typeof v !== "string" || !v.trim()) throw no(`${k} must be a text`);
  }
  const keyEnv = raw.key_env as string | undefined;
  if (keyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw no("key_env is the name of the variable in .env, not the key");
  if (keyEnv !== undefined && !SAYS_SECRET.test(keyEnv)) throw no(`key_env: call the variable something like ${keyEnv.toUpperCase()}_API_KEY, a value is hidden from logs by that name`);
  return raw as unknown as ModelEntry;
}

/** Strict, because a typo here is a model that answers for the wrong money, or not at all. */
export function parseModels(raw: unknown, where: string): ModelListFile {
  if (!isRecord(raw)) throw new Error(`${where}: this is not a list of models, like {"default": "sonnet", "models": {"sonnet": {"via": "claude", "model": "sonnet"}}}`);
  const models: Record<string, ModelEntry> = {};
  for (const [name, entry] of Object.entries(isRecord(raw.models) ? raw.models : {})) {
    if (!NAME.test(name)) throw new Error(`${where}: ${JSON.stringify(name)} cannot be a name: letters, digits and . _ : / - only`);
    models[name] = parseEntry(entry, `${where}: ${name}`);
    portFor(models[name], `${where}: ${name}`); // a bad address or price is said now, not in the middle of a run
  }
  const chosen = raw.default;
  if (chosen !== undefined && !(typeof chosen === "string" && Object.hasOwn(models, chosen))) throw new Error(`${where}: default is ${JSON.stringify(chosen)}, and the list has ${Object.keys(models).join(", ") || "nothing"}`);
  return { ...(chosen !== undefined ? { default: chosen as string } : {}), models };
}

/** The list as it stands on the disk; no file is an empty list. */
export function readModels(path: string): ModelListFile {
  let raw: unknown;
  try {
    raw = loadJson<unknown>(path, {});
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`, { cause: e });
  }
  return parseModels(raw, path);
}

function portFor(e: ModelEntry, at: string, timeoutMs?: number): ModelPort {
  const time = e.timeout_ms ?? timeoutMs;
  const common = { ...(e.model ? { model: e.model } : {}), ...(e.command ? { command: e.command } : {}), ...(time !== undefined ? { timeoutMs: time } : {}) };
  const price = e.price !== undefined ? { price: parsePrice(e.price, `${at}: price`) } : {};
  try {
    switch (e.via) {
      case "claude":
        return new CliModel(common);
      case "codex":
        return new CodexCliModel({ ...common, ...price });
      case "ollama":
        ollamaUrl(e.url);
        return new OllamaModel({ ...common, ...(e.url ? { host: e.url } : {}), ...(e.room ? { leastRoom: e.room } : {}) });
      case "openai":
        return new OpenAiModel({ ...common, url: e.url!, model: e.model!, ...price, ...(e.key_env ? { keyEnv: e.key_env } : {}), ...(e.extra ? { extra: e.extra } : {}) });
    }
  } catch (err) {
    throw new Error(`${at}: ${(err as Error).message}`, { cause: err });
  }
}

export class ModelList implements ModelsPort {
  readonly default?: string;
  private readonly made = new Map<string, ModelPort>();

  constructor(
    private readonly file: ModelListFile,
    /** for an entry that says nothing about time */
    private readonly timeoutMs?: number,
  ) {
    if (file.default !== undefined) this.default = file.default;
  }

  names(): string[] {
    return Object.keys(this.file.models);
  }

  entry(name: string): ModelEntry | undefined {
    return Object.hasOwn(this.file.models, name) ? this.file.models[name] : undefined;
  }

  port(name: string): ModelPort | undefined {
    const e = this.entry(name);
    if (!e) return undefined;
    const port = this.made.get(name) ?? portFor(e, name, this.timeoutMs);
    this.made.set(name, port);
    return port;
  }
}
