// What a model call cost, when that is not simply "the number it printed" (2026-12-23, the idea is AgentRun's caps).
//
// The adapter is the only one who can know. Before this an error of any kind gave the money back, a missing price
// read as $0, and a refusal by the provider was a failed attempt: five of them in fifteen seconds buried work that
// only had to wait for an evening. The JSON below is what claude 2.1.357 really prints without a login.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { CliModel } from "../src/model-cli.js";
import { CodexCliModel } from "../src/model-codex.js";
import { parsePrice, unavailableFor } from "../src/model-price.js";
import { ModelFailure, type ModelPort } from "../src/ports.js";

interface Says {
  stdout?: string;
  stderr?: string;
  /** null = killed by a signal */
  code?: number | null;
  never?: boolean;
  missing?: boolean;
  afterMs?: number;
}

function program(s: Says): typeof spawn {
  return (() => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): void };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      if (s.missing) return child.emit("error", new Error("spawn claude ENOENT"));
      if (s.never) return;
      child.stdout.on("end", () => child.emit("close", s.code === undefined ? 0 : s.code));
      setTimeout(() => {
        child.stderr.end(s.stderr ?? "");
        child.stdout.end(s.stdout ?? "");
      }, s.afterMs ?? 0);
    });
    return child;
  }) as unknown as typeof spawn;
}

async function failureOf(m: ModelPort, over: Partial<Parameters<ModelPort["call"]>[0]> = {}): Promise<ModelFailure> {
  try {
    await m.call({ prompt: "p", capUsd: 1, ...over });
  } catch (e) {
    assert.ok(e instanceof ModelFailure, `an adapter says what a failure cost, got ${String(e)}`);
    return e;
  }
  throw new Error("the call was expected to fail");
}
const claude = (s: Says): CliModel => new CliModel({ spawnFn: program(s) });

test("claude: an answer without a price is an unknown price, not a free one", async () => {
  const r = await claude({ stdout: JSON.stringify({ result: "ok" }) }).call({ prompt: "p", capUsd: 1 });
  assert.equal(r.text, "ok");
  assert.equal(r.costUsd, undefined);
  const priced = await claude({ stdout: JSON.stringify({ result: "ok", total_cost_usd: 0.03, usage: { input_tokens: 7, cache_read_input_tokens: 40, cache_creation_input_tokens: 3, output_tokens: 5 } }) }).call({ prompt: "p", capUsd: 1 });
  assert.equal(priced.costUsd, 0.03);
  assert.deepEqual(priced.tokens, { input: 50, cachedInput: 40, output: 5 }, "everything the model read, and how much of it came from the cache");
});

test("claude: a failure keeps the price it named and says why in its own words", async () => {
  const f = await failureOf(claude({ code: 1, stdout: JSON.stringify({ is_error: true, subtype: "error_during_execution", total_cost_usd: 0.21, result: "the answer broke off" }) }));
  assert.equal(f.costUsd, 0.21);
  assert.match(f.message, /the answer broke off/, "the reason was on stdout and the old message said: no stderr");
  assert.equal(f.retryAfterMs, undefined);
});

test("claude: no login and a reached limit are nobody's failed attempt", async () => {
  const noLogin = await failureOf(claude({ code: 1, stdout: JSON.stringify({ is_error: true, subtype: "success", total_cost_usd: 0, api_error_status: null, result: "Not logged in · Please run /login" }) }));
  assert.equal(noLogin.costUsd, 0);
  assert.ok(noLogin.retryAfterMs! > 0);
  const limit = await failureOf(claude({ code: 1, stdout: JSON.stringify({ is_error: true, total_cost_usd: 0, api_error_status: 429, result: "You've hit your limit · resets 3pm (Europe/Riga)" }) }));
  assert.ok(limit.retryAfterMs! > 0);
  assert.match(limit.message, /resets 3pm/, "the person reads when it comes back");
});

test("claude: cut after it started = unknown; ended by itself with nothing to say, or never started = nothing was spent", async () => {
  assert.equal((await failureOf(new CliModel({ spawnFn: program({ never: true }), timeoutMs: 20 }))).costUsd, undefined, "timed out");
  assert.equal((await failureOf(claude({ code: null }))).costUsd, undefined, "killed");
  assert.equal((await failureOf(claude({ stdout: "plain words" }))).costUsd, undefined, "answered in a shape we cannot read");
  assert.equal((await failureOf(claude({ code: 1, stderr: "unknown option --tools" }))).costUsd, 0);
  const missing = await failureOf(claude({ missing: true }));
  assert.equal(missing.costUsd, 0);
  assert.ok(missing.retryAfterMs! > 0, "a missing program is this machine's trouble, not the message's");
  assert.equal((await failureOf(claude({}), { capUsd: 0 })).costUsd, 0);
  assert.equal((await failureOf(claude({}), { tools: ["Bash"] })).costUsd, 0);
});

test("a call that needs more time than the machine gives gets it, and one that needs less takes none away", async () => {
  const slow = { stdout: JSON.stringify({ result: "ok", total_cost_usd: 0 }), afterMs: 150 };
  const at = (timeoutMs: number): CliModel => new CliModel({ spawnFn: program(slow), timeoutMs });
  assert.equal((await at(20).call({ prompt: "p", capUsd: 1, timeoutMs: 5000 })).text, "ok");
  assert.equal((await at(5000).call({ prompt: "p", capUsd: 1, timeoutMs: 20 })).text, "ok");
  assert.match((await failureOf(at(20), { timeoutMs: 40 })).message, /timed out after 40 ms/);
});

const DONE = '{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\n{"type":"turn.completed","usage":{"input_tokens":1000000,"cached_input_tokens":400000,"output_tokens":100000}}\n';
const codex = (s: Says, o: Record<string, unknown> = {}): CodexCliModel => new CodexCliModel({ jail: "off", spawnFn: program(s), ...o });
const BY_KEY = { loginStatus: () => "Logged in using an API key - sk-...abc" };

test("codex: a subscription pays, so nothing is ever unknown there", async () => {
  const m = codex({ stdout: DONE }, { loginStatus: () => "Logged in using ChatGPT" });
  const r = await m.call({ prompt: "p", capUsd: 1 });
  assert.deepEqual([r.costUsd, r.onPlan], [0, true]);
  assert.equal(m.onPlan, true);
  const cut = await failureOf(codex({ never: true }, { timeoutMs: 20 }));
  assert.deepEqual([cut.costUsd, cut.onPlan], [0, true]);
});

test("codex: behind an API key somebody pays per token, and only a price list can say how much", async () => {
  const blind = codex({ stdout: DONE }, BY_KEY);
  const r = await blind.call({ prompt: "p", capUsd: 1 });
  assert.equal(r.costUsd, undefined);
  assert.equal(r.onPlan, undefined);
  assert.equal(blind.onPlan, false);
  const priced = await codex({ stdout: DONE }, { ...BY_KEY, price: parsePrice("input=1.25 cached=0.125 output=10") }).call({ prompt: "p", capUsd: 5 });
  assert.equal(priced.costUsd, 0.6 * 1.25 + 0.4 * 0.125 + 0.1 * 10);
  assert.equal((await failureOf(codex({ never: true }, { ...BY_KEY, timeoutMs: 20 }))).costUsd, undefined);
  assert.equal((await failureOf(codex({ code: 1, stderr: "bad flag" }, BY_KEY))).costUsd, 0, "no event = no request");
});

test("codex: the plan's limit makes the work wait", async () => {
  const f = await failureOf(codex({ stdout: '{"type":"turn.started"}\n{"type":"error","message":"You\'ve hit your usage limit. Upgrade to Pro or try again at 3:05 PM."}\n' }));
  assert.ok(f.retryAfterMs! > 0);
  assert.match(f.message, /3:05 PM/);
  const own = await failureOf(codex({ stdout: '{"type":"turn.started"}\n{"type":"error","message":"this request was refused by policy"}\n' }));
  assert.equal(own.retryAfterMs, undefined, "an error about this request is this message's failure");
});

test("which words mean that the model answers nobody now", () => {
  const long = unavailableFor("You've hit your session limit")!;
  for (const words of ["You're out of usage credits", "Credit balance is too low", "Quota exceeded. Check your plan and billing details.", "Your access token could not be refreshed", "Invalid API key · Fix external API key"]) assert.equal(unavailableFor(words), long, words);
  const short = unavailableFor("Selected model is at capacity. Please try a different model.")!;
  assert.ok(short < long, "an overloaded server is asked again sooner than a spent plan");
  for (const words of ["exceeded retry limit, last status: 429 Too Many Requests", "API Error: 529 Overloaded", "Connection failed: error sending request"]) assert.equal(unavailableFor(words), short, words);
  assert.equal(unavailableFor("anything at all", 503), short);
  assert.equal(unavailableFor("anything at all", 401), long);
  for (const words of ["prompt is too long: 250000 tokens > 200000 maximum", "answered with no text", "model not found"]) assert.equal(unavailableFor(words), undefined, words);
});

test("a price list is read strictly: a typo is an error, not a free model", () => {
  assert.deepEqual(parsePrice("input=1.25 cached=0.125 output=10"), { input: 1.25, cachedInput: 0.125, output: 10 });
  assert.deepEqual(parsePrice("input=2,output=8"), { input: 2, cachedInput: 2, output: 8 }, "a cache price left out is the input price, never zero");
  for (const bad of ["", "2/8", "input=2", "input=2 output=eight", "input=2 output=8 cache=1", "input=-1 output=8"]) assert.throws(() => parsePrice(bad), /STEM_CELL_MODEL_PRICE/, bad);
});
