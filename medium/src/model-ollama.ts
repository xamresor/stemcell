// A model port for Ollama: a model on the owner's own machine. No price, no plan, and no word of the prompt goes to
// anybody else.
//
// WHY (2026-12-23, the idea is AgentRun's local models). A small shop with letters of its customers in the prompt may
// not want to send them anywhere, and a step that sorts mail does not need the best model there is.
//
// It speaks Ollama's own API, not the OpenAI-shaped one next to it, because only here can the request say how much room
// the model gets. Ollama's default room is small, and a prompt that does not fit is CUT WITHOUT A WORD: the model then
// answers about the rest of it, and nothing looks wrong. So every request names its room, asks for a refusal instead of
// a cut, and an old server that knows no such request is caught by its own count of the tokens.
//
// Plain `node:http` and not `fetch`: that one gives up when no answer has begun after five minutes, and a big model on a
// small machine may take longer.
import { request as http } from "node:http";
import { request as https } from "node:https";
import { CLOSED_MS, unavailableFor } from "./model-price.js";
import { ModelFailure, notClaude, type ModelCall, type ModelPort, type ModelResult } from "./ports.js";

export interface OllamaModelOptions {
  /** the tag as `ollama list` shows it, "qwen3:4b" */
  model?: string;
  /** what OLLAMA_HOST says; absent = this machine */
  host?: string;
  /** the least room a request asks for, in tokens: OLLAMA_CONTEXT_LENGTH, the server's own word for it */
  leastRoom?: number;
  timeoutMs?: number;
}

const PORT = "11434";
/** Loading a model and reading a long prompt on a machine without a graphics card is minutes, not seconds. */
const TIMEOUT_MS = 10 * 60_000;
const LEAST_ROOM = 4096;
/** What is left for the answer, on top of the prompt. A model that thinks first needs more of it. */
const ANSWER = 2048;
const THOUGHTS = 4096;
/** A guess for everyday text in any language. Tables of numbers take more; then the server refuses and the room is doubled. */
const BYTES_PER_TOKEN = 3;

/** OLLAMA_HOST as the `ollama` command reads it: no scheme = http, no port = 11434, and "every address" = this machine. */
export function ollamaUrl(host = ""): string {
  const given = host.trim();
  const bad = (): Error => new Error(`OLLAMA_HOST: cannot read ${JSON.stringify(given.replace(/\/\/.*@/, "//…@"))}. It is an address like 192.168.0.5:11434 or https://box`);
  const m = /^(?:(https?):\/\/)?(\[[0-9a-f:.]*\]|[a-z0-9._-]*)(?::(\d{1,5}))?(\/.*)?$/i.exec(given);
  if (!m) throw bad();
  const scheme = m[1]?.toLowerCase();
  const name = !m[2] || m[2] === "0.0.0.0" ? "127.0.0.1" : m[2] === "[::]" ? "[::1]" : m[2];
  const port = m[3] ?? (scheme === "https" ? "443" : scheme === "http" ? "80" : PORT);
  return `${scheme ?? "http"}://${name}:${port}${(m[4] ?? "").replace(/\/+$/, "")}`;
}

interface Answer {
  error?: string;
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  remote_host?: string;
  remote_model?: string;
  message?: { content?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** What the server said, whatever the status: an error from Ollama is JSON, one from something in between may not be. */
function post(url: string, body: unknown, signal: AbortSignal): Promise<{ status: number; answer: Answer }> {
  return new Promise((done, failed) => {
    const req = (url.startsWith("https:") ? https : http)(url, { method: "POST", signal, headers: { "content-type": "application/json" } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("error", failed);
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        try {
          done({ status: res.statusCode ?? 0, answer: JSON.parse(text) as Answer });
        } catch {
          done({ status: res.statusCode ?? 0, answer: { error: text.trim().slice(0, 400) || "an empty answer" } });
        }
      });
    });
    req.on("error", failed);
    req.end(JSON.stringify(body));
  });
}

/** A model that thinks out loud, on a server that does not know it does: the thoughts stand in front of the answer. */
const answerOnly = (text: string): string => text.replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim();

const TOO_LONG = /exceeds?\b.*\bcontext/i;

export class OllamaModel implements ModelPort {
  readonly name: string;
  constructor(private readonly o: OllamaModelOptions = {}) {
    this.name = `ollama${o.model ? `:${o.model}` : ""}`;
  }

  async call(c: ModelCall): Promise<ModelResult> {
    // no failure here ever cost anything, so an unknown price must never reach the budget
    const fail = (message: string, retryAfterMs?: number): ModelFailure => new ModelFailure(message, { costUsd: 0, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    if (!(c.capUsd > 0)) throw fail("model call refused: the budget authorised nothing (cap 0)");
    const hands = [...(c.tools ?? []), ...(c.mcpTools ?? [])];
    if (hands.length) throw fail(`model call refused: this step looks things up by itself (${hands.join(", ")}), and a model in Ollama only answers what it is asked`);

    const model = notClaude(c.model) ?? this.o.model;
    if (!model) throw fail("model call refused: which model? STEM_CELL_MODEL=<one from `ollama list`>", CLOSED_MS);
    let base: string;
    try {
      base = ollamaUrl(this.o.host);
    } catch (e) {
      throw fail(`model call refused: ${(e as Error).message}`, CLOSED_MS);
    }

    const timeoutMs = c.timeoutMs ?? this.o.timeoutMs ?? TIMEOUT_MS;
    const time = AbortSignal.timeout(timeoutMs);
    const ask = async (path: string, body: unknown): Promise<{ status: number; answer: Answer }> => {
      try {
        return await post(`${base}${path}`, body, time);
      } catch (e) {
        if (time.aborted) throw fail(`${model} at ${base} did not answer within ${timeoutMs} ms`);
        throw fail(`Ollama does not answer at ${base} (${(e as Error).message || (e as NodeJS.ErrnoException).code}). Is it running? ollama serve`, CLOSED_MS);
      }
    };
    const refused = (status: number, a: Answer): ModelFailure => {
      const why = a.error ?? "no reason given";
      if (status === 404) return fail(`${base} has no model ${model} (${why}). To get it: ollama pull ${model}`, CLOSED_MS);
      return fail(`${model} at ${base} refused, ${status}: ${why}`, /more system memory/i.test(why) ? CLOSED_MS : unavailableFor(why, status));
    };

    const show = await ask("/api/show", { model });
    if (show.status !== 200) throw refused(show.status, show.answer);
    const { capabilities, model_info: info = {}, remote_host, remote_model } = show.answer;
    // Ollama also passes prompts on to its own cloud, under tags that look like any other.
    if (remote_host || remote_model) throw fail(`model call refused: ${model} is not on this machine, Ollama passes it on to ${remote_host ?? "its cloud"}. Name one that is here: STEM_CELL_MODEL`, CLOSED_MS);
    if (capabilities && !capabilities.includes("completion")) throw fail(`model call refused: ${model} does not chat (it can: ${capabilities.join(", ")}). Name another: STEM_CELL_MODEL`, CLOSED_MS);
    const trained = Object.entries(info).find(([k]) => k.endsWith(".context_length"))?.[1];
    const most = typeof trained === "number" && trained > 0 ? trained : 2 * LEAST_ROOM;

    const need = Math.ceil(Buffer.byteLength(c.prompt) / BYTES_PER_TOKEN) + ANSWER + (capabilities?.includes("thinking") ? THOUGHTS : 0);
    let room = Math.max(LEAST_ROOM, this.o.leastRoom ?? 0);
    while (room < need) room *= 2; // whole doublings: a model is loaded anew for every other size of its room
    for (room = Math.min(room, most); ; room = Math.min(room * 2, most)) {
      const { status, answer } = await ask("/api/chat", { model, messages: [{ role: "user", content: c.prompt }], stream: false, truncate: false, shift: false, options: { num_ctx: room, num_predict: room } });
      if (TOO_LONG.test(answer.error ?? "") || (answer.prompt_eval_count ?? 0) >= room) {
        if (room < most) continue;
        throw fail(`the prompt is too long for ${model}: ${Buffer.byteLength(c.prompt)} bytes, and it was trained on ${most} tokens`);
      }
      if (status !== 200) throw refused(status, answer);
      if (answer.done_reason === "length") throw fail(`the answer of ${model} was cut off: ${room} tokens were not enough for the prompt and the answer together. More room: OLLAMA_CONTEXT_LENGTH=${room * 2}`);
      const text = answerOnly(answer.message?.content ?? "");
      if (!text) throw fail(`${model} answered with no text`);
      return { text, costUsd: 0, tokens: { input: answer.prompt_eval_count ?? 0, output: answer.eval_count ?? 0 } };
    }
  }
}
