// A model on the owner's own machine: no price, no plan, and no word of the prompt leaves the house
// (2026-12-23, the idea is AgentRun's local models).
//
// The server here is a stand-in that answers in Ollama's own shapes. Real ones were asked by hand (CHANGELOG 3.30.0).
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ModelFailure, OllamaModel, type ModelCall } from "../src/index.js";
import { ollamaUrl } from "../src/model-ollama.js";

type Body = { model: string; messages?: { role: string; content: string }[]; stream?: boolean; truncate?: boolean; shift?: boolean; options?: { num_ctx: number; num_predict: number } };
type Reply = [status: number, body: unknown] | "silence";

const shown = (over: Record<string, unknown> = {}): Reply => [200, { capabilities: ["completion"], model_info: { "general.architecture": "llama", "llama.context_length": 32_768 }, ...over }];
const said = (content: string, over: Record<string, unknown> = {}): Reply => [200, { message: { role: "assistant", content }, done: true, done_reason: "stop", prompt_eval_count: 11, eval_count: 3, ...over }];

/** Closed after the test whatever happens in it: a server left open keeps the whole test run waiting. */
async function ollama(t: TestContext, chat: (b: Body, n: number) => Reply, show: () => Reply = () => shown()): Promise<{ host: string; asked: { path: string; body: Body }[] }> {
  const asked: { path: string; body: Body }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      const body = JSON.parse(text) as Body;
      asked.push({ path: req.url!, body });
      const reply = req.url === "/api/show" ? show() : chat(body, asked.filter((a) => a.path === "/api/chat").length);
      if (reply === "silence") return;
      res.writeHead(reply[0], { "content-type": "application/json" });
      res.end(typeof reply[1] === "string" ? reply[1] : JSON.stringify(reply[1]));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

const call = (over: Partial<ModelCall> = {}): ModelCall => ({ prompt: "Say one word", capUsd: 0.5, ...over });

/** Nothing here ever costs money, so every failure must say zero: an unknown price would eat the owner's budget. */
async function refusal(m: OllamaModel, c = call()): Promise<ModelFailure> {
  const e = await m.call(c).then(() => assert.fail("it answered"), (x: unknown) => x);
  assert.ok(e instanceof ModelFailure, String(e));
  assert.equal(e.costUsd, 0, e.message);
  return e;
}

test("an answer costs nothing, its tokens are counted, and one request holds everything the server must know", async (t) => {
  const o = await ollama(t, () => said(" Hello.\n"));
  const m = new OllamaModel({ host: o.host, model: "qwen3:4b" });
  assert.equal(m.name, "ollama:qwen3:4b");
  assert.deepEqual(await m.call(call()), { text: "Hello.", model: "qwen3:4b", costUsd: 0, tokens: { input: 11, output: 3 } });
  assert.deepEqual(o.asked.map((a) => a.path), ["/api/show", "/api/chat"]);
  assert.deepEqual(o.asked[1]!.body, {
    model: "qwen3:4b",
    messages: [{ role: "user", content: "Say one word" }],
    stream: false,
    truncate: false,
    shift: false,
    options: { num_ctx: 4096, num_predict: 4096 },
  });
});

test("the room grows with the prompt, and a wrong guess is put right before anything is lost", async (t) => {
  // the server's default is to cut a long prompt silently and answer about the rest of it
  const o = await ollama(t, (b) => (b.messages![0]!.content.length > b.options!.num_ctx ? [400, { error: "the input length exceeds the context length" }] : said("ok")));
  const m = new OllamaModel({ host: o.host, model: "m" });
  await m.call(call({ prompt: "7".repeat(9000) }));
  assert.deepEqual(o.asked.flatMap((a) => a.body.options?.num_ctx ?? []), [8192, 16_384]);
  const e = await refusal(m, call({ prompt: "7".repeat(200_000) }));
  assert.match(e.message, /too long.*32768/);
  assert.equal(e.retryAfterMs, undefined, "waiting does not make a prompt shorter");
  await new OllamaModel({ host: o.host, model: "m", leastRoom: 32_768 }).call(call());
  assert.equal(o.asked.at(-1)!.body.options!.num_ctx, 32_768, "the owner may ask for more");
});

test("an old server that cut the prompt by itself is caught by its own count", async (t) => {
  const o = await ollama(t, (b) => said("about the rest", b.options!.num_ctx === 4096 ? { prompt_eval_count: 4096 } : { prompt_eval_count: 5000 }));
  const r = await new OllamaModel({ host: o.host, model: "m" }).call(call());
  assert.equal(r.tokens!.input, 5000);
  assert.deepEqual(o.asked.flatMap((a) => a.body.options?.num_ctx ?? []), [4096, 8192]);
});

test("half an answer is not an answer", async (t) => {
  const o = await ollama(t, () => said("Dear Sir, we are", { done_reason: "length" }));
  const e = await refusal(new OllamaModel({ host: o.host, model: "m" }));
  assert.match(e.message, /cut off/);
  const empty = await ollama(t, () => said("  "));
  assert.match((await refusal(new OllamaModel({ host: empty.host, model: "m" }))).message, /no text/);
});

test("a model's thoughts are not its answer", async (t) => {
  const o = await ollama(t, (_b, n) => (n === 1 ? said("Yes.", { message: { role: "assistant", content: "Yes.", thinking: "they want a word" } }) : said("<think>\nthey want a word\n</think>\n\nYes.")));
  const m = new OllamaModel({ host: o.host, model: "m" });
  assert.equal((await m.call(call())).text, "Yes.");
  assert.equal((await m.call(call())).text, "Yes.");
});

test("what is wrong with this machine makes the work wait, and says what to do", async (t) => {
  const waits = async (m: OllamaModel, why: RegExp): Promise<void> => {
    const e = await refusal(m);
    assert.match(e.message, why);
    assert.ok(e.retryAfterMs! > 0, e.message);
  };
  await waits(new OllamaModel({ host: "127.0.0.1:1", model: "m" }), /127\.0\.0\.1:1.*ollama serve/);
  await waits(new OllamaModel({ host: "127.0.0.1:1" }), /STEM_CELL_MODEL/);
  await waits(new OllamaModel({ host: "ftp://box", model: "m" }), /OLLAMA_HOST/);
  const gone = await ollama(t, () => said("x"), () => [404, { error: "model 'm' not found" }]);
  await waits(new OllamaModel({ host: gone.host, model: "m" }), /ollama pull m/);
  const small = await ollama(t, () => [500, { error: "model requires more system memory (5.5 GiB) than is available (3.1 GiB)" }]);
  await waits(new OllamaModel({ host: small.host, model: "m" }), /more system memory/);
  const busy = await ollama(t, () => [503, { error: "server busy, please try again. maximum pending requests exceeded" }]);
  await waits(new OllamaModel({ host: busy.host, model: "m" }), /busy/);
  const cloud = await ollama(t, () => said("x"), () => shown({ remote_host: "https://ollama.com", remote_model: "big" }));
  await waits(new OllamaModel({ host: cloud.host, model: "big-cloud" }), /not on this machine/);
  assert.equal(cloud.asked.length, 1, "the prompt was not sent");
  const embeds = await ollama(t, () => said("x"), () => shown({ capabilities: ["embedding"] }));
  await waits(new OllamaModel({ host: embeds.host, model: "m" }), /does not chat/);
});

test("what is wrong with one request does not hold up the others", async (t) => {
  const o = await ollama(t, () => [500, "llama runner process has terminated"]);
  const m = new OllamaModel({ host: o.host, model: "m" });
  const e = await refusal(m);
  assert.match(e.message, /500.*terminated/);
  assert.equal(e.retryAfterMs, undefined);
  const hands = await refusal(m, call({ tools: ["Read"] }));
  assert.match(hands.message, /Read/);
  assert.match((await refusal(m, call({ mcpTools: ["mcp__x__y"], mcpConfig: "/x.json" }))).message, /mcp__x__y/);
  assert.equal((await refusal(m, call({ capUsd: 0 }))).message.includes("cap 0"), true);
});

test("a call that takes too long is cut, and the next one is asked as usual", async (t) => {
  const o = await ollama(t, (_b, n) => (n === 1 ? "silence" : said("ok")));
  const m = new OllamaModel({ host: o.host, model: "m", timeoutMs: 150 });
  assert.match((await refusal(m)).message, /150 ms/);
  assert.equal((await m.call(call())).text, "ok");
});

test("a worker that names a Claude model gets the machine's own, and one that names a local model gets that", async (t) => {
  const o = await ollama(t, () => said("ok"));
  const m = new OllamaModel({ host: o.host, model: "house" });
  for (const model of ["haiku", "sonnet", "claude-haiku-4-5", "", "qwen3:4b"]) await m.call(call({ model }));
  assert.deepEqual(o.asked.filter((a) => a.path === "/api/chat").map((a) => a.body.model), ["house", "house", "house", "house", "qwen3:4b"]);
});

test("the address is read the way Ollama itself reads it", () => {
  const same: [string | undefined, string][] = [
    [undefined, "http://127.0.0.1:11434"],
    ["", "http://127.0.0.1:11434"],
    ["0.0.0.0", "http://127.0.0.1:11434"],
    ["0.0.0.0:8080", "http://127.0.0.1:8080"],
    [":8080", "http://127.0.0.1:8080"],
    ["box", "http://box:11434"],
    ["192.168.0.5:11434", "http://192.168.0.5:11434"],
    ["http://box", "http://box:80"],
    ["https://box/ai/", "https://box:443/ai"],
    ["[::1]:9000", "http://[::1]:9000"],
    ["[::]", "http://[::1]:11434"],
  ];
  for (const [said, url] of same) assert.equal(ollamaUrl(said), url, String(said));
  for (const bad of ["ftp://box", "http://user:word@box", "box:port"]) assert.throws(() => ollamaUrl(bad), /OLLAMA_HOST/, bad);
});
