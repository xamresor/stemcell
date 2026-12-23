// A worker in a jail has no key and no way out. It asks through a pipe, and the process that started it makes the call
// (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { ModelFailure, ToolFailure, WayOut, serveWorker, type ModelCall, type ModelResult, type PureCall, type ToolAnswer, type ToolCall } from "../src/index.js";

const call = (over: Partial<ToolCall> = {}): ToolCall => ({ cell: "courier", server: "post", tool: "send", args: { text: "Привет" }, named: true, ...over });

const nobody = (): Promise<never> => Promise.reject(new Error("nobody was to be asked"));

function piped(answer: (c: ToolCall) => Promise<ToolAnswer>, who = (c: ToolCall): ToolCall => c, model: (c: ModelCall, of?: string) => Promise<ModelResult> = nobody): { tools: WayOut; asked: ToolCall[]; hangUp(): void } {
  const asked: ToolCall[] = [];
  const [worker, starter] = duplexPair();
  const pure = {
    answer: async ({ source, questions }: PureCall) => {
      if (source === "no jail") throw new Error("the jail does not stand");
      return questions.map((q) => ({ said: `${source}(${JSON.stringify(q)})`, ran: [0, 1] }));
    },
  };
  serveWorker(starter, { tools: { call: (c) => (asked.push(c), answer(c)) }, who, pure, model });
  return { tools: new WayOut(worker), asked, hangUp: () => void (starter.destroy(), worker.destroy()) };
}

test("the answer comes back as it is, also when several are asked at once", async () => {
  const { tools } = piped(async (c) => {
    const n = c.args.n as number;
    await new Promise((done) => setTimeout(done, 30 - n * 10));
    return { text: `${n}\nПривет`, data: { n } };
  });
  assert.deepEqual(await Promise.all([1, 2, 3].map((n) => tools.call(call({ args: { n } })))), [1, 2, 3].map((n) => ({ text: `${n}\nПривет`, data: { n } })));
});

test("a refusal keeps its meaning on the way", async () => {
  const { tools } = piped(async () => {
    throw new ToolFailure("post: too many letters", "closed", 5000);
  });
  await assert.rejects(tools.call(call()), (e) => e instanceof ToolFailure && e.kind === "closed" && e.retryAfterMs === 5000 && e.message === "post: too many letters");
});

test("who is asking is decided outside: the worker's own word counts for nothing", async () => {
  const { tools, asked } = piped(async () => ({ text: "" }), (c) => ({ ...c, cell: "digest", named: false }));
  await tools.call(call({ cell: "courier", named: true }));
  assert.deepEqual(asked, [{ cell: "digest", server: "post", tool: "send", args: { text: "Привет" }, named: false }]);
});

test("nobody on the other side: what was sent is unknown, and what comes after never left", async () => {
  const { tools, hangUp } = piped(() => new Promise(() => {}));
  const first = tools.call(call()).catch((e: unknown) => e);
  await new Promise((done) => setTimeout(done, 20));
  hangUp();
  const [a, b] = [await first, await tools.call(call()).catch((e: unknown) => e)];
  assert.ok(a instanceof ToolFailure && b instanceof ToolFailure);
  assert.deepEqual([a.kind, b.kind], ["unknown", "closed"]);
});

test("a mistake of ours on the other side is an answer too, and nobody waits for ever", async () => {
  const { tools } = piped(async () => {
    throw new TypeError("x is not a function");
  });
  await assert.rejects(tools.call(call()), (e) => e instanceof ToolFailure && e.kind === "unknown" && /x is not a function/.test(e.message));
});

test("a function that a model wrote goes the same way, because it needs a jail of its own", async () => {
  const { tools, asked } = piped(async () => ({ text: "" }));
  assert.deepEqual(await tools.answer({ source: "f", questions: [1, "ā"] }), [{ said: "f(1)", ran: [0, 1] }, { said: 'f("ā")', ran: [0, 1] }]);
  await assert.rejects(tools.answer({ source: "no jail", questions: [1] }), /the jail does not stand/);
  assert.deepEqual(asked, [], "it is no call to a service");
});

const asking = (model: (c: ModelCall, of?: string) => Promise<ModelResult>) => piped(nobody, undefined, model);
const Q: ModelCall = { prompt: "Привет?", capUsd: 1 };

test("a model is asked outside too: its answer, its price and its name come back", async () => {
  const seen: unknown[] = [];
  const { tools } = asking(async ({ signal, ...c }, of) => (seen.push([c, of, signal instanceof AbortSignal]), { text: "Labdien", costUsd: 0.02, model: "big-1", tokens: { input: 5, output: 2 } }));
  const port = tools.model({ name: "cli:claude", provider: "anthropic" }, "opus");
  assert.deepEqual(await port.call(Q), { text: "Labdien", costUsd: 0.02, model: "big-1", tokens: { input: 5, output: 2 } });
  assert.deepEqual([port.name, port.provider, port.own], ["cli:claude", "anthropic", undefined]);
  assert.deepEqual(seen, [[Q, "opus", true]]);
});

test("what only a model's failure can say arrives with it: the price, the plan, when to come back, whom to call", async () => {
  const said = [{ costUsd: 0, retryAfterMs: 9000 }, { costUsd: 0, onPlan: true }, { costUsd: 0.4, askPerson: true }, {}];
  const { tools } = asking(async (c) => {
    throw new ModelFailure(`no, ${c.prompt}`, said[Number(c.prompt)]!);
  });
  for (const [i, o] of said.entries()) {
    const e = await tools.model({ name: "m" }).call({ ...Q, prompt: String(i) }).catch((x: unknown) => x);
    assert.ok(e instanceof ModelFailure);
    const { costUsd, onPlan, retryAfterMs, askPerson } = e;
    assert.deepEqual([e.message, { costUsd, onPlan, retryAfterMs, askPerson }], [`no, ${i}`, { costUsd: undefined, onPlan: undefined, retryAfterMs: undefined, askPerson: undefined, ...o }]);
  }
});

test("the one outside is gone in the middle of a question: the price is unknown, and on a plan it is nothing", async () => {
  for (const [face, first] of [[{ name: "m" }, undefined], [{ name: "m", onPlan: true }, 0]] as const) {
    const { tools, hangUp } = asking(() => new Promise(() => {}));
    const port = tools.model(face);
    const cut = port.call(Q).catch((e: unknown) => e);
    await new Promise((done) => setTimeout(done, 20));
    hangUp();
    const [a, b] = [(await cut) as ModelFailure, (await port.call(Q).catch((e: unknown) => e)) as ModelFailure];
    assert.deepEqual([a.costUsd, b.costUsd], [first, 0], "what never left costs nothing");
  }
});

test("the worker is gone: the question is ended, because nobody will read the answer", async () => {
  let ended: (() => void) | undefined;
  const over = new Promise<void>((done) => (ended = done));
  const { tools, hangUp } = asking((c) => new Promise(() => c.signal!.addEventListener("abort", ended!)));
  void tools.model({ name: "m" }).call(Q).catch(() => {});
  await new Promise((done) => setTimeout(done, 20));
  hangUp();
  await over;
});
