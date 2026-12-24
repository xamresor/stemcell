// A model port for every service that speaks the OpenAI-shaped chat API: OpenRouter, OpenAI, Mistral, DeepSeek, Groq,
// Gemini, xAI, and a server of the owner's own (LM Studio, vLLM, llama.cpp).
//
// WHY (2026-12-23). A model was whatever program stood on the machine, so a new one meant a new adapter. These services
// ask and answer in one shape. What differs is money and refusals, and that is what most of this file is about.
//
// Three things it does that the command-line tools cannot:
//   · it keeps a call under its price. With a price list the answer is limited to what the money buys, and a prompt that
//     alone costs more is not sent;
//   · it sends the prompt and nothing else: no tools, no files, no settings of the owner;
//   · it says which model answered. A router may have picked another one than was asked for.
import type { IncomingHttpHeaders } from "node:http";
import { HttpFailure, isNear, postJson, type HttpAnswer } from "./model-http.js";
import { answerOnly } from "./model-ollama.js";
import { CLOSED_MS, priceOf, unavailableFor, type ModelPrice } from "./model-price.js";
import { ModelFailure, notClaude, timeFor, type ModelCall, type ModelPort, type ModelResult, type ModelTokens } from "./ports.js";

export interface OpenAiModelOptions {
  /** where the API lives, without "/chat/completions": https://openrouter.ai/api/v1 */
  url: string;
  model: string;
  /** the NAME of the variable with the key; absent = this server asks for none */
  keyEnv?: string;
  /** what the owner pays. Absent = what the service itself names, and otherwise nobody knows */
  price?: ModelPrice;
  timeoutMs?: number;
  /** more fields for every request, as the service documents them: { "reasoning_effort": "low" } */
  extra?: Record<string, unknown>;
}

const TIMEOUT_MS = 5 * 60_000;
/** A guess on the high side, for any language: what the prompt costs is taken off before the answer is measured. */
const BYTES_PER_TOKEN = 3;
/** Fewer tokens than this are not an answer, and paying for the prompt to get them would be waste. */
const LEAST_ANSWER = 256;

/** As the OpenTelemetry conventions call them; any other service goes by its address. */
const PROVIDERS: Record<string, string> = {
  "openrouter.ai": "openrouter",
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "api.mistral.ai": "mistral",
  "api.deepseek.com": "deepseek",
  "api.groq.com": "groq",
  "api.grok.com": "x_ai",
  "api.x.ai": "x_ai",
  "generativelanguage.googleapis.com": "gcp.gemini",
};

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  prompt_cache_hit_tokens?: number;
  cost?: number;
  is_byok?: boolean;
  cost_details?: { upstream_inference_cost?: number | null } | null;
  cost_in_usd_ticks?: number;
}

interface Answer {
  error?: unknown;
  model?: string;
  choices?: { finish_reason?: string | null; message?: { content?: unknown; refusal?: string | null } }[];
  usage?: Usage | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What went wrong, in the service's own words and with its own number. Each of them puts these somewhere else. */
function refusalIn(r: HttpAnswer): { why: string; status: number } | undefined {
  const body = isRecord(r.json) ? r.json : {};
  if (r.status === 200 && body.error === undefined) return undefined;
  if (r.status >= 300 && r.status < 400) return { why: `it moved to ${String(r.headers.location ?? "another address")}, and the key is not sent there by itself. If that is right, change the url`, status: 401 };
  const e = body.error ?? body;
  const words = isRecord(e) ? [e.message ?? e.detail, e.code, e.type] : [e];
  const why = words.filter((w) => (typeof w === "string" && w) || typeof w === "number").join(" · ") || r.text.trim();
  const named = isRecord(e) && typeof e.code === "number" ? e.code : r.status;
  return { why: why.slice(0, 400) || "no reason given", status: r.status === 200 ? named : r.status };
}

const NO_SUCH_MODEL = /model_not_found|\bmodel\b.*(?:does not exist|not found|not exist)|(?:invalid|unknown) model/i;

function askedToWait(h: IncomingHttpHeaders): number | undefined {
  const text = String(h["retry-after"] ?? "");
  const ms = Number(h["retry-after-ms"]) || Number(text) * 1000 || Date.parse(text) - Date.now();
  return ms > 0 ? ms : undefined;
}

/** How long to leave the service alone: its own word, but never sooner than an empty account can be filled. */
function waitFor(why: string, status: number, h: IncomingHttpHeaders): number | undefined {
  if (status === 404 || NO_SUCH_MODEL.test(why)) return CLOSED_MS;
  const wait = unavailableFor(why, status);
  if (wait === undefined) return undefined;
  const asked = askedToWait(h);
  return wait === CLOSED_MS ? Math.max(wait, asked ?? 0) : (asked ?? wait);
}

function tokensOf(u: Usage | null | undefined): ModelTokens | undefined {
  if (typeof u?.prompt_tokens !== "number" || typeof u.completion_tokens !== "number") return undefined;
  const cachedInput = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
  return { input: u.prompt_tokens, output: u.completion_tokens, ...(cachedInput ? { cachedInput } : {}) };
}

/** What the service itself says it took: OpenRouter in credits, one for a dollar, and xAI in ticks. */
function namedPrice(u: Usage | null | undefined): number | undefined {
  if (typeof u?.cost_in_usd_ticks === "number") return u.cost_in_usd_ticks / 1e10;
  if (typeof u?.cost !== "number") return undefined;
  return u.cost + (u.is_byok ? (u.cost_details?.upstream_inference_cost ?? 0) : 0);
}

/** Most services answer with a string. Some answer with a list, and the thoughts are in it too. */
function textIn(content: unknown): string {
  if (Array.isArray(content)) return content.map((p) => (isRecord(p) && p.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
  return typeof content === "string" ? content : "";
}

export class OpenAiModel implements ModelPort {
  readonly name: string;
  readonly provider: string;
  readonly own: boolean;
  /** in the same house, so an address nobody else can read along */
  private readonly near: boolean;
  private readonly base: string;
  /** which name for the longest answer this service takes: the old one or the new one. Nobody takes both everywhere */
  private limitName: "max_tokens" | "max_completion_tokens" = "max_tokens";

  constructor(private readonly o: OpenAiModelOptions) {
    const at = URL.canParse(o.url) ? new URL(o.url) : undefined;
    if (!at || !/^https?:$/.test(at.protocol)) throw new Error(`${JSON.stringify(o.url)} is not an address of a model service, like https://openrouter.ai/api/v1`);
    this.near = isNear(at.hostname);
    this.own = this.near && this.free;
    if (o.keyEnv && at.protocol === "http:" && !this.near) throw new Error(`${o.url}: a key would travel there for everybody to read. Use https`);
    this.base = o.url.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    this.name = `${at.host}:${o.model}`;
    this.provider = PROVIDERS[at.hostname] ?? at.host;
  }

  private get free(): boolean {
    const { price } = this.o;
    return price !== undefined && !price.input && !price.output;
  }

  /** What an answer took. A list of the owner's is the owner's word; without one, the service's own. */
  private price(u: Usage | null | undefined): { costUsd?: number } {
    const { price } = this.o;
    if (this.free) return { costUsd: 0 };
    const tokens = tokensOf(u);
    const costUsd = price ? (tokens ? priceOf(tokens, price) : undefined) : namedPrice(u);
    return costUsd !== undefined ? { costUsd } : {};
  }

  /** How long the answer may be for this money, or undefined when there is nothing to count from. */
  private longest(prompt: string, capUsd: number): number | undefined {
    const { price } = this.o;
    if (!price?.output) return undefined;
    const asked = (Buffer.byteLength(prompt) / BYTES_PER_TOKEN) * price.input;
    return Math.floor((capUsd * 1e6 - asked) / price.output);
  }

  async call(c: ModelCall): Promise<ModelResult> {
    const refuse = (message: string, o: { retryAfterMs?: number; askPerson?: boolean } = {}): ModelFailure => new ModelFailure(`model call refused: ${message}`, { costUsd: 0, ...o });
    if (!(c.capUsd > 0)) throw refuse("the budget authorised nothing (cap 0)");
    const hands = [...(c.tools ?? []), ...(c.mcpTools ?? [])];
    if (hands.length) throw refuse(`this step looks things up by itself (${hands.join(", ")}), and ${this.provider} is only asked over HTTP`, { askPerson: true });
    const key = this.o.keyEnv ? process.env[this.o.keyEnv] : undefined;
    if (this.o.keyEnv && !key) throw refuse(`the key for ${this.provider} is not set: ${this.o.keyEnv} in .env`, { retryAfterMs: CLOSED_MS });

    const model = notClaude(c.model) ?? this.o.model;
    const limit = this.longest(c.prompt, c.capUsd);
    if (limit !== undefined && limit < LEAST_ANSWER) throw refuse(`the prompt alone takes nearly all of the $${c.capUsd} this call may cost with ${model}. More money (max_usd_per_run), a shorter prompt or a cheaper model`, { askPerson: true });

    const r = await this.ask(model, c, limit, key);
    const answer = (isRecord(r.json) ? r.json : {}) as Answer;
    const price = this.price(answer.usage);
    const refused = refusalIn(r);
    if (refused) {
      const retryAfterMs = waitFor(refused.why, refused.status, r.headers);
      throw new ModelFailure(`${model} at ${this.provider} refused, ${refused.status}: ${refused.why}`, { costUsd: price.costUsd ?? 0, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    }
    const choice = answer.choices?.[0];
    const ended = choice?.finish_reason ?? "";
    const no = choice?.message?.refusal || (ended === "content_filter" ? "content_filter" : "");
    if (no) throw new ModelFailure(`${model} at ${this.provider} would not answer: ${String(no).slice(0, 300)}`, { ...price, askPerson: true });
    if (ended === "length" || ended === "model_length") {
      const why = limit !== undefined ? `$${c.capUsd} buys ${limit} tokens of it. More money (max_usd_per_run) or a cheaper model` : "it reached the most this service lets the model write";
      throw new ModelFailure(`the answer of ${model} was cut off: ${why}`, { ...price, askPerson: true });
    }
    const text = answerOnly(textIn(choice?.message?.content));
    if (!text) throw new ModelFailure(`${model} at ${this.provider} answered with no text${ended && ended !== "stop" ? ` (${ended})` : ""}`, price);
    const tokens = tokensOf(answer.usage);
    return { text, model: answer.model || model, ...price, ...(tokens ? { tokens } : {}) };
  }

  /** The question, with the longest answer said in the words this service takes. A refused word costs nothing. */
  private async ask(model: string, c: ModelCall, limit: number | undefined, key: string | undefined): Promise<HttpAnswer> {
    const timeoutMs = timeFor(c, this.o.timeoutMs ?? TIMEOUT_MS);
    const signal = AbortSignal.timeout(timeoutMs);
    const body = { ...this.o.extra, model, messages: [{ role: "user", content: c.prompt }], stream: false };
    const other = this.limitName === "max_tokens" ? "max_completion_tokens" : "max_tokens";
    const names = limit === undefined ? [undefined] : [this.limitName, other, undefined];
    for (const name of names) {
      const r = await postJson(`${this.base}/chat/completions`, name ? { ...body, [name]: limit } : body, { signal, gone: c.signal, ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}) }).catch((e: unknown) => {
        throw this.unreachable(e, signal.aborted ? `${model} at ${this.provider} did not answer within ${timeoutMs} ms` : undefined);
      });
      if (name && r.status === 400 && /max_(?:completion_)?tokens/.test(r.text)) continue;
      if (name) this.limitName = name as typeof this.limitName;
      return r;
    }
    throw new Error("unreachable: the last question carries no limit");
  }

  /** Cut before it was sent: free. Cut after that: the service may have worked, and nobody knows what it took. */
  private unreachable(e: unknown, late?: string): ModelFailure {
    const why = (e as Error).message;
    if (e instanceof HttpFailure && !e.sent) {
      return new ModelFailure(`${this.provider} does not answer at ${this.base} (${why})`, { costUsd: 0, cause: e, retryAfterMs: this.near ? CLOSED_MS : (unavailableFor(why) ?? CLOSED_MS) });
    }
    return new ModelFailure(late ?? `the connection to ${this.provider} broke before the answer came (${why})`, { ...this.price(undefined), cause: e });
  }
}
