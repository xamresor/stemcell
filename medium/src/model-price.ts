// Two things only a model adapter can tell, and both decide what the layer above does next: what a call cost when the
// tool did not say it, and whether a refusal was about this request or about everybody's.
//
// WHY (2026-12-23, the idea is AgentRun's). An unknown price was written down as $0, and a spent plan was a failed
// attempt: five of them in a quarter of a minute, and the work was buried although it only had to wait for the evening.
import { ModelFailure, type ModelTokens } from "./ports.js";
import { ProcessFailure } from "./process.js";

/** US dollars per million tokens, the way a provider's price page prints them. */
export interface ModelPrice {
  input: number;
  cachedInput: number;
  output: number;
}

/**
 * `STEM_CELL_MODEL_PRICE="input=1.25 cached=0.125 output=10"`, or `free` for a server of the owner's own. Strict, because
 * a typo that reads as a free model is the very mistake this file exists for. A cache price left out is the input price:
 * too much, never too little.
 */
export function parsePrice(text: string, where = "STEM_CELL_MODEL_PRICE"): ModelPrice {
  if (text.trim() === "free") return { input: 0, cachedInput: 0, output: 0 };
  const bad = (why: string): Error => new Error(`${where}: ${why}. It is US dollars per million tokens, like "input=1.25 cached=0.125 output=10", or "free"`);
  const got = new Map<string, number>();
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(input|cached|output)=(\d+(?:\.\d+)?)$/.exec(part);
    if (!m) throw bad(`cannot read ${JSON.stringify(part)}`);
    got.set(m[1]!, Number(m[2]));
  }
  const input = got.get("input");
  const output = got.get("output");
  if (input === undefined || output === undefined) throw bad(`${input === undefined ? "input" : "output"} is missing`);
  return { input, cachedInput: got.get("cached") ?? input, output };
}

export function priceOf(t: ModelTokens, p: ModelPrice): number {
  const cached = Math.min(t.cachedInput ?? 0, t.input);
  return ((t.input - cached) * p.input + cached * p.cachedInput + t.output * p.output) / 1_000_000;
}

/** A spent plan, an empty account, a dead login or no program at all: the next minute will not change that. */
export const CLOSED_MS = 15 * 60_000;
/** Overloaded, rate-limited or not reachable: usually over soon. */
const BUSY_MS = 2 * 60_000;

const CLOSED =
  /\b(?:hit|reached) your\b[^.]*\blimit|usage.?limit|spend limit|out of (?:extra )?usage|credit balance is too low|credit_balance_exhausted|insufficient (?:balance|credits|funds)|quota exceeded|insufficient_quota|not logged in|run \/login|(?:invalid|incorrect) api key|authentication_error|(?:access|refresh) token/i;
const BUSY =
  /temporarily limiting|overloaded|at capacity|rate.?limit|too many requests|(?:status|error|http)\W{0,3}(?:429|502|503|504|529)\b|connection (?:failed|error|refused|reset)|unable to connect|stream disconnected|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b/i;

/**
 * How long to leave the provider alone, or undefined when the refusal was about this one request.
 *
 * The words decide before the status: a spent plan and a busy minute are both 429. A plain 500 is not in the list,
 * because one bad request can cause it every time and would hold up everybody else's work.
 */
export function unavailableFor(message: string, status?: number | null): number | undefined {
  if (/temporarily limiting/i.test(message)) return BUSY_MS;
  if (CLOSED.test(message)) return CLOSED_MS;
  if (BUSY.test(message)) return BUSY_MS;
  if (status === 401 || status === 402) return CLOSED_MS;
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 529) return BUSY_MS;
  return undefined;
}

/** A program that is not there or may not run is this machine's trouble; a prompt too long for a command line is its own. */
const MACHINE = new Set(["ENOENT", "EACCES", "EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]);

/**
 * What `collect` or `spawn` threw, as a model failure. A call that ran out of time was sent, so its price is unknown.
 * Anything else happened before the program ran. `spawn` itself throws for some errors (a prompt over 128 KB is E2BIG).
 */
export function notAnswered(e: unknown, label: string): ModelFailure {
  if (e instanceof ProcessFailure && e.started) return new ModelFailure(e.message, { cause: e });
  const code = (e as NodeJS.ErrnoException).code;
  const message = e instanceof ProcessFailure ? e.message : `${label} could not be started: ${(e as Error).message}`;
  return new ModelFailure(message, { costUsd: 0, cause: e, ...(code !== undefined && MACHINE.has(code) ? { retryAfterMs: CLOSED_MS } : {}) });
}

/** True for a program that did not end by itself: a signal, or a jail that reports the signal as 128 and more. */
export const wasCut = (code: number | null): boolean => code === null || code > 128;
