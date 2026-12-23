// One adapter for every service that speaks the OpenAI-shaped chat API (2026-12-23).
//
// The server here is a stand-in that answers in the shapes the services document. What differs between them is money and
// refusals, and both decide what the budget and the queue do next, so that is what is tested.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { ModelFailure, OpenAiModel, isNear, parsePrice, type ModelCall, type OpenAiModelOptions } from "../src/index.js";

type Body = Record<string, unknown> & { model: string; messages: { role: string; content: string }[] };
type Reply = [status: number, body: unknown, headers?: Record<string, string>] | "silence" | "hang up";

const said = (content: string, over: Record<string, unknown> = {}, choice: Record<string, unknown> = {}): Reply => [
  200,
  { model: "maker/model-2026", choices: [{ finish_reason: "stop", message: { role: "assistant", content }, ...choice }], usage: { prompt_tokens: 1000, completion_tokens: 200 }, ...over },
];

async function service(t: TestContext, answer: (b: Body, n: number) => Reply): Promise<{ url: string; asked: { path: string; body: Body; headers: IncomingHttpHeaders }[] }> {
  const asked: { path: string; body: Body; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      const body = JSON.parse(text) as Body;
      asked.push({ path: req.url!, body, headers: req.headers });
      const reply = answer(body, asked.length);
      if (reply === "silence") return;
      if (reply === "hang up") return void req.socket.destroy();
      res.writeHead(reply[0], { "content-type": "application/json", ...reply[2] });
      res.end(typeof reply[1] === "string" ? reply[1] : JSON.stringify(reply[1]));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked };
}

const call = (over: Partial<ModelCall> = {}): ModelCall => ({ prompt: "Say one word", capUsd: 0.5, ...over });
const PRICE = parsePrice("input=2 cached=0.5 output=10");

async function refusal(o: OpenAiModelOptions, c = call()): Promise<ModelFailure> {
  const e = await new OpenAiModel(o).call(c).then(() => assert.fail("it answered"), (x: unknown) => x);
  assert.ok(e instanceof ModelFailure, String(e));
  return e;
}

test("one question, one answer, and the key only in the header", async (t) => {
  process.env.TEST_MODEL_API_KEY = "key-for-the-test-only";
  t.after(() => delete process.env.TEST_MODEL_API_KEY);
  const s = await service(t, () => said(" Hello.\n"));
  const m = new OpenAiModel({ url: `${s.url}/chat/completions/`, model: "maker/model", keyEnv: "TEST_MODEL_API_KEY", price: PRICE, extra: { reasoning_effort: "low" } });
  const r = await m.call(call());
  assert.deepEqual(r, { text: "Hello.", model: "maker/model-2026", costUsd: (1000 * 2 + 200 * 10) / 1e6, tokens: { input: 1000, output: 200 } });
  assert.equal(s.asked[0]!.path, "/v1/chat/completions", "the address may be pasted whole");
  assert.equal(s.asked[0]!.headers.authorization, "Bearer key-for-the-test-only");
  const { max_tokens: _, ...body } = s.asked[0]!.body;
  assert.deepEqual(body, { reasoning_effort: "low", model: "maker/model", messages: [{ role: "user", content: "Say one word" }], stream: false });
});

test("the price: the owner's list, then what the service names, and otherwise nobody knows", async (t) => {
  const cached = { usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } } };
  const s = await service(t, (_b, n) => [said("x", cached), said("x", { usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.0123 } }), said("x", { usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } } }), said("x", { usage: { prompt_tokens: 10, completion_tokens: 2, cost_in_usd_ticks: 25_000_000 } }), said("x"), said("x", { usage: undefined })][n - 1]!);
  const cost = async (price?: OpenAiModelOptions["price"]): Promise<number | undefined> => (await new OpenAiModel({ url: s.url, model: "m", ...(price ? { price } : {}) }).call(call())).costUsd;
  assert.equal(await cost(PRICE), (600 * 2 + 400 * 0.5 + 200 * 10) / 1e6);
  assert.equal(await cost(), 0.0123, "OpenRouter names its price");
  assert.equal(await cost(), 0.021, "with the owner's own key it names two");
  assert.equal(await cost(), 0.0025, "xAI counts in ticks");
  assert.equal(await cost(), undefined, "tokens and no price list: unknown is not free");
  assert.equal(await cost(PRICE), undefined, "a price list and no tokens is not a price either");
});

test("what a call may cost is said to the service, in the words that service takes", async (t) => {
  const s = await service(t, (b) => ("max_tokens" in b ? [400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", code: "unsupported_parameter" } }] : said("ok")));
  const m = new OpenAiModel({ url: s.url, model: "m", price: PRICE });
  await m.call(call({ capUsd: 0.05 }));
  await m.call(call({ capUsd: 0.05 }));
  assert.equal(s.asked.length, 3, "it asks once which name is right and remembers it");
  const limit = s.asked[2]!.body.max_completion_tokens as number;
  assert.ok(limit > 4900 && limit <= 5000, `$0.05 buys 5000 tokens of answer at $10 a million, less the prompt: ${limit}`);
  await new OpenAiModel({ url: s.url, model: "m" }).call(call());
  assert.ok(!("max_tokens" in s.asked[3]!.body), "with no price list there is nothing to count from");
});

test("a prompt that alone costs more than is allowed is not sent", async (t) => {
  const s = await service(t, () => said("ok"));
  const e = await refusal({ url: s.url, model: "m", price: PRICE }, call({ prompt: "7".repeat(300_000), capUsd: 0.1 }));
  assert.match(e.message, /prompt alone/);
  assert.deepEqual([e.costUsd, e.askPerson, s.asked.length], [0, true, 0]);
  assert.match((await refusal({ url: s.url, model: "m" }, call({ capUsd: 0 }))).message, /authorised nothing/);
  assert.match((await refusal({ url: s.url, model: "m" }, call({ tools: ["Read"] }))).message, /looks things up/);
  assert.equal(s.asked.length, 0);
});

test("half an answer and a refusal are not answers, and asking again would only cost the same again", async (t) => {
  const s = await service(t, (_b, n) => [said("Dear Sir, we", {}, { finish_reason: "length" }), said("", {}, { message: { content: null, refusal: "I cannot help with that" } }), said("", {}, { finish_reason: "content_filter" })][n - 1]!);
  const o = { url: s.url, model: "m", price: PRICE };
  const spent = (1000 * 2 + 200 * 10) / 1e6;
  for (const [n, words] of [/cut off/, /I cannot help with that/, /content_filter/].entries()) {
    const e = await refusal(o);
    assert.match(e.message, words);
    assert.deepEqual([e.askPerson, e.costUsd], [true, spent], `answer ${n + 1} was paid for all the same`);
  }
});

test("who has to wait, and for how long: the service's own word, then the kind of refusal", async (t) => {
  const MIN = 60_000;
  const cases: [Reply, RegExp, number | undefined][] = [
    [[429, { error: { message: "slow down" } }, { "retry-after": "300" }], /slow down/, 5 * MIN],
    [[429, { error: { message: "You have no credit left", type: "insufficient_quota", code: "credit_balance_exhausted" } }], /no credit/, 15 * MIN],
    [[402, { error: { code: 402, message: "Insufficient credits" } }], /Insufficient/, 15 * MIN],
    [[401, { detail: "Invalid API Key" }], /Invalid API Key/, 15 * MIN],
    [[400, { error: "Incorrect API key provided" }], /Incorrect API key/, 15 * MIN],
    [[404, { error: { message: "The model `m` does not exist", code: "model_not_found" } }], /does not exist/, 15 * MIN],
    [[400, { object: "error", message: "Invalid model: m", code: "1500" }], /Invalid model/, 15 * MIN],
    [[503, "upstream is restarting"], /restarting/, 2 * MIN],
    [[200, { error: { code: 502, message: "Provider returned error" } }], /Provider returned/, 2 * MIN],
    [[400, { error: { message: "messages[0] is too long" } }], /too long/, undefined],
    [[500, { error: { message: "internal" } }], /internal/, undefined],
    [[301, "", { location: "https://elsewhere.example/v1" }], /elsewhere\.example/, 15 * MIN],
  ];
  const s = await service(t, (_b, n) => cases[n - 1]![0]);
  for (const [reply, words, wait] of cases) {
    const e = await refusal({ url: s.url, model: "m", price: PRICE });
    assert.match(e.message, words, JSON.stringify(reply));
    assert.deepEqual([e.retryAfterMs, e.costUsd], [wait, 0], `${JSON.stringify(reply)}: refused before any work, so it is free`);
  }
});

test("a call that was cut after it was sent has no known price, except on a server of the owner's own", async (t) => {
  const s = await service(t, (b) => (b.messages[0]!.content === "hang" ? "hang up" : "silence"));
  const late = await refusal({ url: s.url, model: "m", price: PRICE, timeoutMs: 80 });
  assert.match(late.message, /did not answer within 80 ms/);
  assert.equal(late.costUsd, undefined);
  assert.equal((await refusal({ url: s.url, model: "m", price: PRICE }, call({ prompt: "hang" }))).costUsd, undefined);
  assert.equal((await refusal({ url: s.url, model: "m", price: parsePrice("free"), timeoutMs: 80 })).costUsd, 0);
});

test("a server that is not there, a key that is not set, and an address that would show the key to everybody", async () => {
  const gone = await refusal({ url: "http://127.0.0.1:9/v1", model: "m" });
  assert.match(gone.message, /does not answer at/);
  assert.deepEqual([gone.costUsd, gone.retryAfterMs], [0, 15 * 60_000]);
  const noKey = await refusal({ url: "https://service.example/v1", model: "m", keyEnv: "TEST_NO_SUCH_API_KEY" });
  assert.match(noKey.message, /TEST_NO_SUCH_API_KEY.*\.env/);
  assert.deepEqual([noKey.costUsd, noKey.retryAfterMs], [0, 15 * 60_000]);
  assert.throws(() => new OpenAiModel({ url: "http://service.example/v1", model: "m", keyEnv: "X_API_KEY" }), /https/);
  assert.doesNotThrow(() => new OpenAiModel({ url: "http://192.168.0.5:8000/v1", model: "m", keyEnv: "X_API_KEY" }));
  assert.throws(() => new OpenAiModel({ url: "service", model: "m" }), /address/);
});

test("near is this machine and this house, and nothing that anybody else can reach", () => {
  for (const near of ["localhost", "127.0.0.1", "::1", "[::1]", "10.1.2.3", "192.168.1.20", "172.16.0.1", "100.101.1.1", "box", "box.local", "nas.home.arpa", "fd00::1"]) assert.equal(isNear(near), true, near);
  for (const far of ["8.8.8.8", "172.32.0.1", "192.169.0.1", "100.128.0.1", "api.openai.com", "localhost.example.com", "2001:db8::1", "fd.example.com"]) assert.equal(isNear(far), false, far);
});
